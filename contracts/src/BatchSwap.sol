// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {ISwapVenue} from "./ISwapVenue.sol";

/// @notice Private swaps by batching. Everyone in a batch deposits an encrypted amount of the
/// same token. When the batch closes, only the SUM is decrypted. That sum is traded once on a
/// public exchange, and each depositor claims their share of the proceeds, computed on
/// ciphertexts. No individual order size is ever revealed.
///
/// Limits, stated plainly:
/// - One public price floor per batch, set when it opens. If the trade cannot meet it, the
///   whole batch is refunded.
/// - A batch hides a depositor only among the others. If everyone else in a batch colludes,
///   they can subtract their own amounts from the public sum.
/// - One direction per batch. Opposite directions are not netted against each other.
/// - Only the tokens named when this contract is deployed can be swapped. Every batch pays out
///   of one shared balance, so a token this contract cannot vouch for must never be credited.
contract BatchSwap is ZamaMultiChainConfig, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        Open,
        Unwrapping, // sum is being decrypted
        Settled,
        Refunded
    }

    struct Batch {
        ERC7984ERC20Wrapper tokenIn;
        ERC7984ERC20Wrapper tokenOut;
        uint48 closeTime;
        uint32 depositors;
        uint32 minDepositors;
        Status status;
        /// Minimum output per unit of input, both in underlying token units, scaled by 1e18.
        uint256 minPriceE18;
        euint64 total;
        bytes32 unwrapId;
        uint64 totalIn;
        uint64 totalOut;
    }

    ISwapVenue public immutable venue;
    uint256 public batchCount;
    mapping(uint256 => Batch) public batches;
    mapping(uint256 => mapping(address => euint64)) public depositOf;
    /// Tokens this contract trusts to report what really moved. Fixed at deployment.
    mapping(address => bool) public supported;
    /// The burnt sum each closed batch is waiting to have decrypted.
    mapping(uint256 => euint64) private _burnt;

    event Opened(uint256 indexed id, address indexed tokenIn, address indexed tokenOut, uint48 closeTime, uint256 minPriceE18, uint32 minDepositors);
    event Deposited(uint256 indexed id, address indexed depositor);
    event Closed(uint256 indexed id, bytes32 unwrapId);
    event Settled(uint256 indexed id, uint64 totalIn, uint64 totalOut);
    event Refunded(uint256 indexed id);
    event Claimed(uint256 indexed id, address indexed depositor, address indexed to);

    error BadParams();
    error NotOpen();
    error TooEarly();
    error WrongStatus();
    error NothingToClaim();
    error UnsupportedToken();

    constructor(ISwapVenue venue_, ERC7984ERC20Wrapper[] memory tokens) {
        venue = venue_;
        for (uint256 i; i < tokens.length; ++i) {
            supported[address(tokens[i])] = true;
        }
    }

    function open(
        ERC7984ERC20Wrapper tokenIn,
        ERC7984ERC20Wrapper tokenOut,
        uint48 closeTime,
        uint256 minPriceE18,
        uint32 minDepositors
    ) external returns (uint256 id) {
        if (address(tokenIn) == address(tokenOut) || closeTime <= block.timestamp) revert BadParams();
        // Anyone may call `settle`, and so may choose the moment the batch trades. The floor is
        // the only thing that limits what a caller who moves the price first can take, so a
        // batch without one is not allowed.
        if (minPriceE18 == 0) revert BadParams();
        if (!supported[address(tokenIn)] || !supported[address(tokenOut)]) revert UnsupportedToken();
        id = ++batchCount;
        Batch storage b = batches[id];
        b.tokenIn = tokenIn;
        b.tokenOut = tokenOut;
        b.closeTime = closeTime;
        b.minPriceE18 = minPriceE18;
        b.minDepositors = minDepositors;
        emit Opened(id, address(tokenIn), address(tokenOut), closeTime, minPriceE18, minDepositors);
    }

    /// @notice Add an encrypted amount to a batch. The caller must have made this contract an
    /// operator on `tokenIn`. Depositing an encrypted zero is allowed and looks the same.
    function deposit(uint256 id, externalEuint64 encryptedAmount, bytes calldata inputProof) external nonReentrant {
        Batch storage b = batches[id];
        if (address(b.tokenIn) == address(0) || b.status != Status.Open || block.timestamp >= b.closeTime) {
            revert NotOpen();
        }
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(b.tokenIn));
        // Credit what actually moved: a transfer the caller cannot afford moves zero.
        euint64 moved = b.tokenIn.confidentialTransferFrom(msg.sender, address(this), amount);

        euint64 prev = depositOf[id][msg.sender];
        if (!FHE.isInitialized(prev)) b.depositors += 1;
        euint64 mine = FHE.isInitialized(prev) ? FHE.add(prev, moved) : moved;
        FHE.allowThis(mine);
        FHE.allow(mine, msg.sender);
        depositOf[id][msg.sender] = mine;

        euint64 total = FHE.isInitialized(b.total) ? FHE.add(b.total, moved) : moved;
        FHE.allowThis(total);
        b.total = total;
        emit Deposited(id, msg.sender);
    }

    /// @notice After the close time, anyone starts settlement. Too few depositors means the
    /// batch is refunded without the sum ever being decrypted.
    function close(uint256 id) external nonReentrant {
        Batch storage b = batches[id];
        if (address(b.tokenIn) == address(0) || b.status != Status.Open) revert NotOpen();
        if (block.timestamp < b.closeTime) revert TooEarly();
        if (b.depositors == 0 || b.depositors < b.minDepositors) {
            b.status = Status.Refunded;
            emit Refunded(id);
            return;
        }
        // Unwrapping burns the sum and asks the network to decrypt exactly that one number.
        FHE.allowTransient(b.total, address(b.tokenIn));
        b.unwrapId = b.tokenIn.unwrap(address(this), address(this), b.total);
        _burnt[id] = b.tokenIn.unwrapAmount(b.unwrapId);
        b.status = Status.Unwrapping;
        emit Closed(id, b.unwrapId);
    }

    /// @notice Anyone delivers the decrypted sum with the network's proof. The wrapper checks
    /// the proof, this contract trades the sum once, and wraps the proceeds.
    function settle(uint256 id, uint64 clearTotal, bytes calldata decryptionProof) external nonReentrant {
        Batch storage b = batches[id];
        if (b.status != Status.Unwrapping) revert WrongStatus();
        IERC20 uIn = IERC20(b.tokenIn.underlying());
        IERC20 uOut = IERC20(b.tokenOut.underlying());

        if (b.tokenIn.unwrapRequester(b.unwrapId) != address(0)) {
            b.tokenIn.finalizeUnwrap(b.unwrapId, clearTotal, decryptionProof);
        } else {
            // Anyone may finalize the unwrap on the token itself, which sends the money here and
            // leaves nothing to finalize. Check the proof against the burnt sum directly, so the
            // batch still settles.
            bytes32[] memory handles = new bytes32[](1);
            handles[0] = euint64.unwrap(_burnt[id]);
            FHE.checkSignatures(handles, abi.encode(clearTotal), decryptionProof);
        }
        // What the token paid out for the proven sum. Not measured from the balance, which
        // other batches share.
        uint256 got = uint256(clearTotal) * b.tokenIn.rate();

        if (got == 0) {
            b.status = Status.Settled;
            emit Settled(id, 0, 0);
            return;
        }

        // The trade and the wrapping of its proceeds run as one call that either fully happens
        // or fully does not. If only the trade were guarded, a failure while wrapping the
        // proceeds would revert `settle` every time and the batch could never finish.
        try this.tradeAndWrap(id, got) returns (uint64 outUnits) {
            b.totalIn = clearTotal;
            b.totalOut = outUnits;
            b.status = Status.Settled;
            emit Settled(id, clearTotal, outUnits);
        } catch {
            // Price floor not met (or the venue or the wrapping failed): put the input back and
            // refund.
            uIn.forceApprove(address(b.tokenIn), got);
            b.tokenIn.wrap(address(this), got);
            b.status = Status.Refunded;
            emit Refunded(id);
        }
    }

    /// @notice Only this contract calls this, from inside `settle`. It is external so that
    /// `settle` can undo all of it at once if any step fails.
    function tradeAndWrap(uint256 id, uint256 got) external returns (uint64) {
        if (msg.sender != address(this)) revert WrongStatus();
        Batch storage b = batches[id];
        IERC20 uIn = IERC20(b.tokenIn.underlying());
        IERC20 uOut = IERC20(b.tokenOut.underlying());

        uint256 outBefore = uOut.balanceOf(address(this));
        uIn.forceApprove(address(venue), got);
        venue.swap(uIn, uOut, got, (got * b.minPriceE18) / 1e18);
        uint256 rate = b.tokenOut.rate();
        // Counted from what arrived, not from what the venue says it sent. Anything smaller
        // than one confidential unit stays here.
        uint256 outUnits = (uOut.balanceOf(address(this)) - outBefore) / rate;
        if (outUnits > type(uint64).max) outUnits = type(uint64).max;
        uOut.forceApprove(address(b.tokenOut), outUnits * rate);
        b.tokenOut.wrap(address(this), outUnits * rate);
        return uint64(outUnits);
    }

    /// @notice Collect proceeds (or a refund) to any address, typically a fresh one-time account.
    function claim(uint256 id, address to) external nonReentrant {
        Batch storage b = batches[id];
        if (b.status != Status.Settled && b.status != Status.Refunded) revert WrongStatus();
        euint64 mine = depositOf[id][msg.sender];
        if (!FHE.isInitialized(mine)) revert NothingToClaim();
        depositOf[id][msg.sender] = euint64.wrap(bytes32(0));

        if (b.status == Status.Refunded) {
            FHE.allowTransient(mine, address(b.tokenIn));
            b.tokenIn.confidentialTransfer(to, mine);
        } else if (b.totalIn != 0) {
            // mine * totalOut / totalIn, on ciphertext. Rounds down; dust stays here.
            euint64 payout = FHE.mulDiv(mine, b.totalOut, b.totalIn);
            FHE.allowTransient(payout, address(b.tokenOut));
            b.tokenOut.confidentialTransfer(to, payout);
        }
        emit Claimed(id, msg.sender, to);
    }
}
