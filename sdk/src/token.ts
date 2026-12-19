// ABIs for the encrypted token (an ERC-7984 wrapper around a plain ERC-20) and the send router.
import { parseAbi } from "viem";

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
  "function symbol() view returns (string)",
]);

export const wrapperAbi = parseAbi([
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function setOperator(address operator, uint48 until)",
  "function wrap(address to, uint256 amount)",
  "function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)",
  "function confidentialTransfer(address to, bytes32 amount) returns (bytes32)",
  "function symbol() view returns (string)",
]);

export const routerAbi = parseAbi([
  "struct Output { address stealthAccount; bytes1 viewTag; bytes ciphertext; bytes memo; bytes32 amount; }",
  "function send(address token, Output[] outputs, bytes inputProof, uint256 stipendEach) payable",
  "event Sent(address indexed token, address indexed from, uint256 outputs, uint256 stipendEach)",
]);
