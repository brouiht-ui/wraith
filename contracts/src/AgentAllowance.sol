// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {Announcer} from "./Announcer.sol";

/// @notice A budget for an AI agent that nobody else can read, with a daily limit the agent
/// cannot break.
///
/// An owner funds an allowance with a confidential token and names the address their agent
/// signs with. The agent pays out of it to one-time accounts, in the same shape as
/// SendRouter: several outputs, one real, the rest encrypted zeros. The balance, the daily
/// limit, the amount spent and every payment amount are encrypted; the limit is checked on
/// the encrypted numbers.
///
/// A payment that would break the limit, or exceed the balance, is not rejected. Rejecting
/// would tell the world a limit was hit. Instead every output carries an encrypted zero and
/// the transaction looks like any other. The agent and the owner can decrypt what was
/// actually sent.
///
/// What stays public: that an allowance exists, who owns it, which address the agent signs
/// with, when it pays, the one-time accounts it pays, and whether it is paused. All
/// allowances share this contract's token balance, so the token itself shows only "the
/// allowance contract paid" for every agent.
contract AgentAllowance is ZamaMultiChainConfig {
    IERC7984 public immutable token;
    Announcer public immutable announcer;

    uint256 public constant PERIOD = 1 days;
    uint256 public constant MAX_OUTPUTS = 8;

    struct Allowance {
        address owner;
        address agent;
        bool paused;
        uint64 periodStart; // start of the current spending day
        euint64 balance;
        euint64 dailyLimit;
        euint64 spent; // within the current spending day
    }

    struct Output {
        address stealthAccount;
        bytes1 viewTag;
        bytes ciphertext; // ML-KEM-768, lets the recipient find and control the account
        bytes memo; // optional, encrypted off-chain for the recipient
        externalEuint64 amount;
    }

    mapping(uint256 id => Allowance) public allowances;
    uint256 public count;

    event Created(uint256 indexed id, address indexed owner, address indexed agent);
    event Funded(uint256 indexed id, euint64 added);
    event LimitChanged(uint256 indexed id);
    event Paused(uint256 indexed id, bool paused);
    event Withdrawn(uint256 indexed id, euint64 amount);
    /// @param requested what the agent asked to send in total (owner can decrypt)
    /// @param sent what was sent: `requested`, or zero if it broke the limit (owner and agent can decrypt)
    /// @param note free-form bytes the agent encrypts off-chain for its owner (who was paid, for what)
    event Paid(uint256 indexed id, euint64 requested, euint64 sent, uint256 outputs, uint256 stipendEach, bytes note);

    error NotOwner();
    error NotAgent();
    error IsPaused();
    error BadOutputCount(uint256 n);
    error WrongStipendTotal(uint256 sent, uint256 expected);
    error StipendFailed(uint256 index);
    error GasTopUpFailed();
    error ZeroAgent();
    error BadOutput(uint256 index);

    constructor(IERC7984 token_, Announcer announcer_) {
        token = token_;
        announcer = announcer_;
    }

    modifier onlyOwner(uint256 id) {
        if (msg.sender != allowances[id].owner) revert NotOwner();
        _;
    }

    // ------------------------------------------------------------------ owner

    /// @notice Open an allowance for `agent`. The caller must have made this contract an
    /// operator on the token. Any BNB sent along is forwarded to the agent for gas.
    /// @param inputProof one proof covering `funds` and `dailyLimit`
    function create(address agent, externalEuint64 funds, externalEuint64 dailyLimit, bytes calldata inputProof)
        external
        payable
        returns (uint256 id)
    {
        if (agent == address(0)) revert ZeroAgent();
        id = ++count;
        Allowance storage a = allowances[id];
        a.owner = msg.sender;
        a.agent = agent;
        a.periodStart = uint64(block.timestamp);
        a.balance = _pull(FHE.fromExternal(funds, inputProof));
        a.dailyLimit = FHE.fromExternal(dailyLimit, inputProof);
        a.spent = FHE.asEuint64(0);
        _share(a);
        emit Created(id, msg.sender, agent);
        emit Funded(id, a.balance);
        if (msg.value != 0) {
            (bool ok,) = agent.call{value: msg.value}("");
            if (!ok) revert GasTopUpFailed();
        }
    }

    function fund(uint256 id, externalEuint64 amount, bytes calldata inputProof) external onlyOwner(id) {
        Allowance storage a = allowances[id];
        euint64 added = _pull(FHE.fromExternal(amount, inputProof));
        a.balance = FHE.add(a.balance, added);
        FHE.allow(added, a.owner);
        _share(a);
        emit Funded(id, added);
    }

    function setDailyLimit(uint256 id, externalEuint64 dailyLimit, bytes calldata inputProof) external onlyOwner(id) {
        Allowance storage a = allowances[id];
        a.dailyLimit = FHE.fromExternal(dailyLimit, inputProof);
        _share(a);
        emit LimitChanged(id);
    }

    /// @notice Stop or resume the agent. Public on purpose: it is the owner's emergency brake.
    function setPaused(uint256 id, bool paused) external onlyOwner(id) {
        allowances[id].paused = paused;
        emit Paused(id, paused);
    }

    /// @notice Take everything that is left back to the owner.
    function withdraw(uint256 id) external onlyOwner(id) {
        Allowance storage a = allowances[id];
        euint64 all = a.balance;
        FHE.allowTransient(all, address(token));
        euint64 moved = token.confidentialTransfer(a.owner, all);
        a.balance = FHE.sub(a.balance, moved);
        FHE.allow(moved, a.owner);
        _share(a);
        emit Withdrawn(id, moved);
    }

    // ------------------------------------------------------------------ agent

    /// @notice Pay one-time accounts out of the allowance. Intended use: one real output and
    /// decoys carrying an encrypted zero. If the total breaks the daily limit or the balance,
    /// every output carries zero instead.
    /// @param inputProof one proof covering every output's amount
    /// @param stipendEach BNB forwarded to each output so its owner can pay a relayer later
    function pay(
        uint256 id,
        Output[] calldata outputs,
        bytes calldata inputProof,
        uint256 stipendEach,
        bytes calldata note
    ) external payable {
        Allowance storage a = allowances[id];
        if (msg.sender != a.agent) revert NotAgent();
        if (a.paused) revert IsPaused();
        uint256 n = outputs.length;
        if (n == 0 || n > MAX_OUTPUTS) revert BadOutputCount(n);
        if (msg.value != stipendEach * n) revert WrongStipendTotal(msg.value, stipendEach * n);
        // An output that names this contract would take the amount off the allowance while the
        // tokens stay in the shared pool, where no allowance owns them and nobody can take them
        // out. The zero address is refused here too, rather than deep inside the token.
        for (uint256 i; i < n; ++i) {
            address to = outputs[i].stealthAccount;
            if (to == address(this) || to == address(0)) revert BadOutput(i);
        }

        if (block.timestamp >= uint256(a.periodStart) + PERIOD) {
            a.periodStart = uint64(block.timestamp);
            a.spent = FHE.asEuint64(0);
        }

        (euint64[] memory amounts, euint64 requested, ebool allowed) = _check(a, outputs, inputProof);
        euint64 zero = FHE.asEuint64(0);

        // Book the payment before anything is sent. The stipend call below hands control to
        // the output address; if that is the agent, a second `pay` from inside it must see the
        // updated numbers, or it would be checked against the old ones and spend twice.
        euint64 sent = FHE.select(allowed, requested, zero);
        a.spent = FHE.add(a.spent, sent);
        a.balance = FHE.sub(a.balance, sent);
        _share(a);
        // Decrypting needs the contract's own permission as well as the reader's.
        FHE.allowThis(requested);
        FHE.allowThis(sent);
        FHE.allow(requested, a.owner);
        FHE.allow(sent, a.owner);
        FHE.allow(sent, a.agent);

        for (uint256 i; i < n; ++i) {
            Output calldata o = outputs[i];
            euint64 amount = FHE.select(allowed, amounts[i], zero);
            FHE.allowTransient(amount, address(token));
            token.confidentialTransfer(o.stealthAccount, amount);
            announcer.announce(o.stealthAccount, o.viewTag, o.ciphertext, o.memo);
            if (stipendEach != 0) {
                (bool ok,) = o.stealthAccount.call{value: stipendEach}("");
                if (!ok) revert StipendFailed(i);
            }
        }
        emit Paid(id, requested, sent, n, stipendEach, note);
    }

    // --------------------------------------------------------------- internal

    /// Sum the outputs and decide, on encrypted numbers, whether the payment is allowed.
    function _check(Allowance storage a, Output[] calldata outputs, bytes calldata inputProof)
        private
        returns (euint64[] memory amounts, euint64 total, ebool allowed)
    {
        uint256 n = outputs.length;
        amounts = new euint64[](n);
        amounts[0] = FHE.fromExternal(outputs[0].amount, inputProof);
        total = amounts[0];
        // Within the limit on its own. Without this, `dailyLimit - total` below could wrap.
        allowed = FHE.le(total, a.dailyLimit);
        for (uint256 i = 1; i < n; ++i) {
            amounts[i] = FHE.fromExternal(outputs[i].amount, inputProof);
            euint64 next = FHE.add(total, amounts[i]);
            // A sum that wrapped past 2^64 would look small; refuse it.
            allowed = FHE.and(allowed, FHE.ge(next, total));
            total = next;
        }
        allowed = FHE.and(allowed, FHE.le(total, a.dailyLimit));
        allowed = FHE.and(allowed, FHE.le(a.spent, FHE.sub(a.dailyLimit, total)));
        allowed = FHE.and(allowed, FHE.le(total, a.balance));
    }

    /// Move the caller's tokens in and return how much actually arrived (zero if they had too little).
    function _pull(euint64 amount) private returns (euint64) {
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransferFrom(msg.sender, address(this), amount);
    }

    /// Let the contract keep using the three numbers, and let the owner and the agent decrypt them.
    function _share(Allowance storage a) private {
        FHE.allowThis(a.balance);
        FHE.allow(a.balance, a.owner);
        FHE.allow(a.balance, a.agent);
        FHE.allowThis(a.dailyLimit);
        FHE.allow(a.dailyLimit, a.owner);
        FHE.allow(a.dailyLimit, a.agent);
        FHE.allowThis(a.spent);
        FHE.allow(a.spent, a.owner);
        FHE.allow(a.spent, a.agent);
    }
}
