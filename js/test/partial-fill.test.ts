// Partial fills: a quote whose swap would stop at the price limit (pool liquidity ran out) is refused before anything is signed, and the
// destination-swap helper wraps a native-input swap in multicall(..., refundETH) so unused native value never stays on the router.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getAddress } from 'ethers';
import {
  PreflightError, Route, encodeDestSwapExtraData, encodeX1ExtraData, hitsPriceLimit, MIN_SQRT_RATIO, MAX_SQRT_RATIO, MULTICALL_SELECTOR, REFUND_ETH_SELECTOR,
} from '../src/index.js';
import { v3RouterIface } from '../src/encoding.js';
import { E18, RECIPIENT } from './world.js';
import { codes, nothingSent, setup, x1World, x3req } from './helpers.js';

const AT_MIN = MIN_SQRT_RATIO + 1n;
const AT_MAX = MAX_SQRT_RATIO - 1n;
const x1 = (sender: string) => ({ route: Route.BSC_USDT_TO_ONEUSD, amount: 100n * E18, sender, recipient: RECIPIENT });

test('hitsPriceLimit: only the two limits the router and the quoter substitute for sqrtPriceLimitX96 = 0', () => {
  assert.equal(hitsPriceLimit(AT_MIN), true);
  assert.equal(hitsPriceLimit(AT_MAX), true);
  for (const p of [0n, MIN_SQRT_RATIO, MAX_SQRT_RATIO, AT_MIN + 1n, AT_MAX - 1n, 79228162514264337593543950336n]) assert.equal(hitsPriceLimit(p), false, String(p));
});

test('X1: a quote that ends at either price limit is refused with X1_PARTIAL_FILL; an ordinary price passes', async () => {
  for (const p of [AT_MIN, AT_MAX]) {
    const x = x1World();
    x.w.x1PriceAfter = p;
    await assert.rejects(() => x.client.quote(x1(x.wallet.address)), (e: any) => e instanceof PreflightError && codes(e).includes('X1_PARTIAL_FILL'));
  }
  const x = x1World();
  x.w.x1PriceAfter = 79228162514264337593543950336n;
  await x.client.quote(x1(x.wallet.address));
});

test('X1: liquidity that runs out while the approve is pending stops the send at the re-quote; no bridge tx', async () => {
  const x = x1World();
  const q = await x.client.quote(x1(x.wallet.address));
  x.w.onApprove = () => { x.w.x1PriceAfter = AT_MIN; };
  await assert.rejects(() => x.client.send(x.wallet, q), (e: any) => e instanceof PreflightError && e.stage === 'requote' && codes(e).includes('X1_PARTIAL_FILL'));
  assert.equal(x.w.approveCalls.length, 1);
  assert.equal(x.w.chains.bsc.logs.length, 0);
});

test('X3: a hop that ends at the price limit is refused with X3_PARTIAL_FILL at quote() (0 approve / sign / broadcast) and at the re-quote', async () => {
  { const { w, c, wallet, client } = setup();
    w.x3PriceAfter = AT_MIN;
    await assert.rejects(() => client.quote(x3req(wallet.address, c.one.tokens.USDTx!.address)), (e: any) => e instanceof PreflightError && codes(e).includes('X3_PARTIAL_FILL'));
    nothingSent(w); }
  { const { w, c, wallet, client } = setup();
    const q = await client.quote(x3req(wallet.address, c.one.tokens.USDTx!.address));
    w.onApprove = () => { w.x3PriceAfter = AT_MAX; };
    await assert.rejects(() => client.send(wallet, q), (e: any) => e instanceof PreflightError && e.stage === 'requote' && codes(e).includes('X3_PARTIAL_FILL'));
    assert.equal(w.approveCalls.length, 1);
    assert.equal(w.chains.one.logs.length, 0); }
});

test('encodeDestSwapExtraData: ERC20 in is the plain exactInputSingle (= X1); native in is router || multicall([exactInputSingle, refundETH])', () => {
  const router = getAddress('0x0e36011c70e28df14b7eb39aab23f8e9f3fa39ba');
  const base = {
    router, tokenIn: getAddress('0x731a104a4461ae45bfef520468b43c262d35e682'), tokenOut: getAddress('0xff42c13d927a6b9265236619161accb227b6d452'),
    fee: 100, recipient: RECIPIENT, deadline: 1_700_000_000, amountIn: 5n * E18, amountOutMinimum: 4n * E18,
  };
  assert.equal(encodeDestSwapExtraData({ ...base, nativeIn: false }), encodeX1ExtraData(base));

  const native = encodeDestSwapExtraData({ ...base, nativeIn: true });
  assert.equal(getAddress('0x' + native.slice(2, 42)), router);
  const call = '0x' + native.slice(42);
  assert.equal(call.slice(0, 10), MULTICALL_SELECTOR);
  const [inner] = v3RouterIface.decodeFunctionData('multicall', call);
  assert.equal(inner.length, 2);
  assert.equal(inner[0], '0x' + encodeX1ExtraData(base).slice(42), 'the first call is the same exactInputSingle');
  assert.equal(inner[1], REFUND_ETH_SELECTOR, 'the second call is refundETH()');
});
