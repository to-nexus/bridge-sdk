import { Interface, concat, dataLength, dataSlice, getAddress, keccak256, toBeHex } from 'ethers';
import { bridgeAbi, clRouterAbi, hyperTokenAbi, swapBridgeRouterAbi, v3RouterAbi } from './abi/index.js';
import type { DexKind } from './networks-types.js';

export const FORWARD_SELECTOR = '0x55fd0776'; // bridgeTokenForwarded(uint256,address,uint256,uint256,uint256,bytes)
export const CORE_SELECTOR = '0x9438568d'; // transferToCoreFor(address,uint256)
export const EXACT_INPUT_SINGLE_SELECTOR = '0x414bf389'; // Uniswap V3 SwapRouter (deadline-in-struct variant)
/** exactInputSingle on the Slipstream CL SwapRouter (int24 tickSpacing in place of uint24 fee) */
export const CL_EXACT_INPUT_SINGLE_SELECTOR = '0xa026383e';
/** quoteExactInputSingle on the Slipstream CL QuoterV2 */
export const CL_QUOTE_EXACT_INPUT_SINGLE_SELECTOR = '0x9e7defe6';
export const MULTICALL_SELECTOR = '0xac9650d8'; // multicall(bytes[])
export const REFUND_ETH_SELECTOR = '0x12210e8a'; // refundETH()

export const bridgeIface = new Interface(bridgeAbi as any);
export const hyperTokenIface = new Interface(hyperTokenAbi as any);
export const swapBridgeRouterIface = new Interface(swapBridgeRouterAbi as any);
export const v3RouterIface = new Interface(v3RouterAbi as any);
export const clRouterIface = new Interface(clRouterAbi as any);

export const INT24_MIN = -(2 ** 23);
export const INT24_MAX = 2 ** 23 - 1;

/** exactInputSingle selector of the DEX's swap router */
export const exactInputSelector = (dex: DexKind | undefined): string => (dex === 'cl' ? CL_EXACT_INPUT_SINGLE_SELECTOR : EXACT_INPUT_SINGLE_SELECTOR);

/** RangeError unless `tickSpacing` is an integer in the int24 range of the ABI (the encoder never truncates). */
export function checkInt24(tickSpacing: number): void {
  if (!Number.isInteger(tickSpacing) || tickSpacing < INT24_MIN || tickSpacing > INT24_MAX) {
    throw new RangeError(`tickSpacing ${tickSpacing} is outside the int24 range [${INT24_MIN}, ${INT24_MAX}]`);
  }
}

/** checkInt24 plus the rule for a real pool: its tick spacing is > 0. */
export function checkPoolTickSpacing(tickSpacing: number): void {
  checkInt24(tickSpacing);
  if (tickSpacing <= 0) throw new RangeError(`tickSpacing ${tickSpacing} must be > 0`);
}

function checkDex(dex: DexKind | undefined): void {
  if (dex !== undefined && dex !== 'v3' && dex !== 'cl') throw new RangeError(`unknown dex "${String(dex)}" (expected "v3" or "cl")`);
}

export interface BridgeTokenCall {
  toChainId: number | bigint;
  fromToken: string;
  to: string;
  value: bigint;
  networkFee: bigint;
  exFee: bigint;
  extraData: string;
}

export function encodeBridgeToken(i: BridgeTokenCall): string {
  return bridgeIface.encodeFunctionData('bridgeToken', [i.toChainId, i.fromToken, i.to, i.value, i.networkFee, i.exFee, i.extraData]);
}

/** extraData = target (20 B) || calldata */
export function packExtraData(target: string, calldata: string): string {
  return concat([getAddress(target), calldata]);
}

export interface ForwardInput {
  hub: string;
  destChainId: number | bigint;
  toDest: string;
  value2: bigint;
  networkFee2: bigint;
  exFee2Declared: bigint;
  inner: string; // '0x' or the X2 extraData
}

/** hop-1 extraData: hub bridge || bridgeTokenForwarded(destChainId, toDest, v2, nf2, ef2', inner) */
export function encodeForwardExtraData(i: ForwardInput): string {
  const call = bridgeIface.encodeFunctionData('bridgeTokenForwarded', [i.destChainId, i.toDest, i.value2, i.networkFee2, i.exFee2Declared, i.inner]);
  return packExtraData(i.hub, call);
}

export interface CoreInput {
  token: string;
  coreRecipient: string;
  value: bigint;
}
/** X2 innermost extraData: HyperEVM ONE token || transferToCoreFor(coreRecipient, value). Never use transferToCore(uint256). */
export function encodeCoreExtraData(i: CoreInput): string {
  return packExtraData(i.token, hyperTokenIface.encodeFunctionData('transferToCoreFor', [i.coreRecipient, i.value]));
}

export interface X1Input {
  /** swap router that is called (V3 SwapRouter, or the Slipstream CL SwapRouter when dex is 'cl') */
  router: string;
  tokenIn: string;
  tokenOut: string;
  /** V3 pool fee tier (ignored when dex is 'cl') */
  fee: number;
  recipient: string;
  deadline: number | bigint;
  amountIn: bigint;
  amountOutMinimum: bigint;
  /** undefined or 'v3' = Uniswap V3 (selector 0x414bf389); 'cl' = Slipstream CL (selector 0xa026383e) */
  dex?: DexKind;
  /** CL pool tick spacing, int24 range (used only when dex is 'cl') */
  tickSpacing?: number;
}
/**
 * X1 extraData: swap router || exactInputSingle((tokenIn, tokenOut, fee | tickSpacing, recipient, deadline, amountIn, amountOutMinimum, 0)).
 * V3 (default) encodes uint24 fee; dex 'cl' encodes int24 tickSpacing (two's complement for negative values; the int24 range is enforced).
 */
export function encodeX1ExtraData(i: X1Input): string {
  checkDex(i.dex);
  if (i.dex === 'cl') {
    const ts = i.tickSpacing ?? NaN;
    checkInt24(ts);
    const call = clRouterIface.encodeFunctionData('exactInputSingle', [[i.tokenIn, i.tokenOut, ts, i.recipient, i.deadline, i.amountIn, i.amountOutMinimum, 0]]);
    return packExtraData(i.router, call);
  }
  const call = v3RouterIface.encodeFunctionData('exactInputSingle', [[i.tokenIn, i.tokenOut, i.fee, i.recipient, i.deadline, i.amountIn, i.amountOutMinimum, 0]]);
  return packExtraData(i.router, call);
}

export interface DestSwapInput extends Omit<X1Input, 'dex' | 'tickSpacing'> {
  /** the bridge delivers the native coin and the executor forwards it as msg.value; tokenIn must then be the wrapped native token (WCROSS) */
  nativeIn: boolean;
}
/**
 * extraData for a swap the BridgeExecutor runs on the destination chain (Uniswap V3 SwapRouter ABI, exactInputSingle, sqrtPriceLimitX96 = 0).
 * - ERC20 in: router || exactInputSingle(...), same as X1. The executor pays the recipient whatever input the swap did not use.
 * - native in: router || multicall([exactInputSingle(...), refundETH()]). The router does not return unused native value on its own: if the
 *   pool runs out of liquidity, the rest stays on the router, where anyone can take it with refundETH. refundETH sends it back to the executor,
 *   which pays it to the recipient.
 */
export function encodeDestSwapExtraData(i: DestSwapInput): string {
  const swap = v3RouterIface.encodeFunctionData('exactInputSingle', [[i.tokenIn, i.tokenOut, i.fee, i.recipient, i.deadline, i.amountIn, i.amountOutMinimum, 0]]);
  if (!i.nativeIn) return packExtraData(i.router, swap);
  return packExtraData(i.router, v3RouterIface.encodeFunctionData('multicall', [[swap, v3RouterIface.encodeFunctionData('refundETH', [])]]));
}

export interface SwapBridgeInput {
  tokenIn: string;
  tokenOut: string;
  /** 3-byte pool key of the 1-hop path: the V3 fee tier, or the tick spacing on a Slipstream CL router */
  fee: number;
  amountIn: bigint;
  amountOutMinimum: bigint;
  toChainId: number | bigint;
  recipient: string;
  extraData: string;
  deadline: number | bigint;
  native: boolean;
}
const MAX_POOL_KEY = 0xffffff;

/**
 * The 1-hop SwapBridgeRouter path `tokenIn (20 B) | pool key (3 B) | tokenOut (20 B)`. The pool key is the V3 fee tier, or the tick spacing when
 * the router is deployed against a Slipstream CL swap router: the router passes the 3 bytes through unchanged.
 */
export function x3Path(tokenIn: string, poolKey: number, tokenOut: string): string {
  if (!Number.isInteger(poolKey) || poolKey < 0 || poolKey > MAX_POOL_KEY) throw new RangeError(`pool key ${poolKey} does not fit in 3 bytes`);
  return concat([getAddress(tokenIn), toBeHex(poolKey, 3), getAddress(tokenOut)]);
}

/** Inverse of x3Path; any length other than one hop (43 B) gives undefined. */
export function splitX3Path(path: string): { tokenIn: string; poolKey: number; tokenOut: string } | undefined {
  if (dataLength(path) !== 43) return undefined;
  return { tokenIn: getAddress(dataSlice(path, 0, 20)), poolKey: Number(BigInt(dataSlice(path, 20, 23))), tokenOut: getAddress(dataSlice(path, 23)) };
}

/** The SwapBridgeRouter entry point X3 uses: the path variant (the single-pool variants do not exist on a CL router). */
export const x3Method = (native: boolean): string => (native ? 'swapBridgeExactInputETH' : 'swapBridgeExactInput');

/** X3: SwapBridgeRouter.swapBridgeExactInput(ETH)((path, amountIn, amountOutMinimum, (toChainId, recipient, extraData)), deadline), path = x3Path(tokenIn, fee, tokenOut) */
export function encodeSwapBridge(i: SwapBridgeInput): string {
  const params = [x3Path(i.tokenIn, i.fee, i.tokenOut), i.amountIn, i.amountOutMinimum, [i.toChainId, i.recipient, i.extraData]];
  return swapBridgeRouterIface.encodeFunctionData(x3Method(i.native), [params, i.deadline]);
}

/** A decoded X3 SwapBridgeRouter call (path variant, one hop). */
export interface X3Call {
  tokenIn: string;
  tokenOut: string;
  poolKey: number;
  amountIn: bigint;
  amountOutMinimum: bigint;
  toChainId: bigint;
  recipient: string;
  extraData: string;
  deadline: bigint;
}

/** Decodes `swapBridgeExactInput(ETH)` calldata with a 1-hop path; a string is the reason it is not one. */
export function decodeX3Call(data: string, native: boolean): X3Call | string {
  let d;
  try { d = swapBridgeRouterIface.parseTransaction({ data }); } catch { return 'not a SwapBridgeRouter call'; }
  if (!d || d.name !== x3Method(native)) return 'unexpected swap function';
  const p = d.args[0];
  const path = splitX3Path(p[0]);
  if (!path) return 'path is not a single pool (tokenIn | 3-byte pool key | tokenOut)';
  return { ...path, amountIn: p[1], amountOutMinimum: p[2], toChainId: p[3][0], recipient: p[3][1], extraData: String(p[3][2]), deadline: d.args[1] };
}

export const hashExtraData = (extraData: string): string => keccak256(extraData);
