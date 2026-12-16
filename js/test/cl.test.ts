// Slipstream CL (dex "cl") support for X1: encoding vectors cross-checked against `cast calldata`, config defaulting, the X1 flow through the fake
// RPC world on the built-in testnet configuration, and the rejection of the other DEX's selector. Mirrors go/bridgesdk/cl_test.go.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Wallet, getAddress, keccak256, toBeHex } from 'ethers';
import {
  AddressNotConfiguredError, BridgeClient, CL_EXACT_INPUT_SINGLE_SELECTOR, CL_QUOTE_EXACT_INPUT_SINGLE_SELECTOR, EXACT_INPUT_SINGLE_SELECTOR, INT24_MAX, INT24_MIN,
  NetworkMismatchError, PreflightError, Route, UnsupportedRouteError, dexOf, encodeDestSwapExtraData, encodeX1ExtraData, getNetwork, getNetworksData, swapView,
} from '../src/index.js';
import type { NetworksData, Quote } from '../src/index.js';
import { clRouterIface } from '../src/encoding.js';
import { checkX1, decodeX1Struct } from '../src/extra.js';
import { E18, RECIPIENT, World, bridgeI, clFactoryI, clQuoterI } from './world.js';
import { sealForTest, x1World } from './helpers.js';

// Expected calldata produced with foundry `cast calldata` (A = 0x11..11, B = 0x22..22, C = 0x33..33, deadline 1800000000, amountIn 100e18,
// amountOutMinimum 99e18, quote amountIn 1e18). Same constants as the Go test; do not regenerate them with the SDK encoders.
const CAST = {
  clExactInputSingle200: '0xa026383e0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000000000c80000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000',
  clExactInputSingleMin: '0xa026383e00000000000000000000000011111111111111111111111111111111111111110000000000000000000000002222222222222222222222222222222222222222ffffffffffffffffffffffffffffffffffffffffffffffffffffffffff8000000000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000',
  clExactInputSingleMax: '0xa026383e0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000007fffff0000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000',
  v3ExactInputSingle500: '0x414bf3890000000000000000000000001111111111111111111111111111111111111111000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000000001f40000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000',
  clQuote200: '0x9e7defe6000000000000000000000000111111111111111111111111111111111111111100000000000000000000000022222222222222222222222222222222222222220000000000000000000000000000000000000000000000000de0b6b3a764000000000000000000000000000000000000000000000000000000000000000000c80000000000000000000000000000000000000000000000000000000000000000',
  clQuoteNeg1: '0x9e7defe6000000000000000000000000111111111111111111111111111111111111111100000000000000000000000022222222222222222222222222222222222222220000000000000000000000000000000000000000000000000de0b6b3a7640000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff0000000000000000000000000000000000000000000000000000000000000000',
};
const A = getAddress('0x1111111111111111111111111111111111111111');
const B = getAddress('0x2222222222222222222222222222222222222222');
const C = getAddress('0x3333333333333333333333333333333333333333');
const MIN_SQRT_PLUS_1 = 4295128740n; // MIN_SQRT_RATIO + 1: the quote stopped at the price limit (liquidity ran out)

test('CL selectors and ABI: router / quoter / factory / pool selectors', () => {
  assert.equal(EXACT_INPUT_SINGLE_SELECTOR, '0x414bf389');
  assert.equal(CL_EXACT_INPUT_SINGLE_SELECTOR, '0xa026383e');
  assert.equal(CL_QUOTE_EXACT_INPUT_SINGLE_SELECTOR, '0x9e7defe6');
  assert.equal(clRouterIface.getFunction('exactInputSingle')!.selector, '0xa026383e');
  assert.equal(clQuoterI.getFunction('quoteExactInputSingle')!.selector, '0x9e7defe6');
  assert.equal(clFactoryI.getFunction('getPool')!.selector, '0x28af8d0b');
});

test('CL encoding vectors match `cast calldata` (incl. negative / int24 bounds); the int24 range is enforced, never truncated', () => {
  const x1 = (o: object) => {
    const ed = encodeX1ExtraData({ router: C, tokenIn: A, tokenOut: B, fee: 0, recipient: C, deadline: 1_800_000_000, amountIn: 100n * E18, amountOutMinimum: 99n * E18, ...o });
    assert.equal(ed.slice(0, 42).toLowerCase(), C.toLowerCase());
    return '0x' + ed.slice(42);
  };
  assert.equal(x1({ dex: 'cl', tickSpacing: 200 }), CAST.clExactInputSingle200);
  assert.equal(x1({ dex: 'cl', tickSpacing: INT24_MIN }), CAST.clExactInputSingleMin);
  assert.equal(x1({ dex: 'cl', tickSpacing: INT24_MAX }), CAST.clExactInputSingleMax);
  assert.equal(x1({ dex: 'v3', fee: 500 }), CAST.v3ExactInputSingle500);
  assert.equal(x1({ fee: 500 }), CAST.v3ExactInputSingle500, 'default dex is V3');
  assert.equal(clQuoterI.encodeFunctionData('quoteExactInputSingle', [[A, B, E18, 200, 0]]), CAST.clQuote200);
  assert.equal(clQuoterI.encodeFunctionData('quoteExactInputSingle', [[A, B, E18, -1, 0]]), CAST.clQuoteNeg1);
  for (const ts of [INT24_MAX + 1, INT24_MIN - 1, 1.5]) assert.throws(() => x1({ dex: 'cl', tickSpacing: ts }), RangeError, `X1 tickSpacing ${ts}`);
  assert.throws(() => x1({ dex: 'v4' }), RangeError);
  // the destination-swap helper stays Uniswap V3 only (its input type has no dex / tickSpacing)
  const dest = encodeDestSwapExtraData({ router: C, tokenIn: A, tokenOut: B, fee: 500, recipient: C, deadline: 1_800_000_000, amountIn: 100n * E18, amountOutMinimum: 99n * E18, nativeIn: false });
  assert.equal('0x' + dest.slice(42, 50), EXACT_INPUT_SINGLE_SELECTOR);
  // structural decoding: a negative tickSpacing is not a real pool; a valid CL call decodes with dex + tickSpacing
  assert.throws(() => decodeX1Struct(C + CAST.clExactInputSingleMin.slice(2)), (e: any) => e instanceof UnsupportedRouteError && /tickSpacing/.test(e.message));
  const x = decodeX1Struct(C + CAST.clExactInputSingle200.slice(2));
  assert.deepEqual([x.dex, x.tickSpacing, x.fee], ['cl', 200, 0]);
  assert.equal(decodeX1Struct(C + CAST.v3ExactInputSingle500.slice(2)).dex, undefined);
});

test('dex config: absent = v3 (mainnet); testnet is cl with a verified cl block and keeps the V3 keys and the top-level swapBridgeRouter; unknown dex refused', () => {
  const main = getNetwork('mainnet'), testnet = getNetwork('testnet');
  assert.equal(dexOf(main), 'v3');
  assert.equal(main.chains.one.swap!.dex, undefined);
  assert.equal(main.chains.one.swap!.cl, undefined);
  assert.equal(dexOf(testnet), 'cl');
  const cl = testnet.chains.one.swap!.cl!;
  assert.ok(cl.swapRouter && cl.quoterV2 && cl.factory);
  assert.equal(cl.x1Pool!.tickSpacing, 200);
  assert.equal(testnet.chains.one.swap!.x1Pool, null);
  assert.ok(testnet.chains.one.tokens.ONEUSD);
  assert.ok(testnet.chains.one.swap!.swapBridgeRouter && main.chains.one.swap!.swapBridgeRouter);
  const sv = swapView(testnet);
  assert.deepEqual([sv.dex, sv.router, sv.quoter, sv.factory, sv.pool, sv.tickSpacing, sv.fee], ['cl', cl.swapRouter, cl.quoterV2, cl.factory, cl.x1Pool!.pool, 200, 0]);
  const mv = swapView(main);
  assert.deepEqual([mv.dex, mv.router, mv.fee, mv.tickSpacing], ['v3', main.chains.one.swap!.v3SwapRouter, 0, 0]);
  const bad = structuredClone(getNetworksData()) as NetworksData;
  (bad.networks.mainnet.chains.one.swap as any).dex = 'v4';
  assert.throws(() => dexOf(bad.networks.mainnet), RangeError);
  assert.throws(() => new BridgeClient({ network: 'mainnet', networksData: bad, providers: {} as any }), RangeError);
});

/** the built-in testnet (dex "cl") with the X1 prerequisites: USDT pair, executor whitelist of the CL router, funded sender */
function clX1World() {
  const w = World.testnet();
  const c = w.net.chains;
  const usdt = c.bsc.tokens.USDT!.address, usdtx = c.one.tokens.USDTx!.address, router = c.one.swap!.cl!.swapRouter!;
  w.setPair('bsc', c.one.chainId, usdt, usdtx, true);
  w.setFee('bsc', c.one.chainId, usdt, { min: 5n * E18, nf: 0n, rate: 0n });
  w.execWhitelist.add(`one:${router.toLowerCase()}`);
  const wallet = new Wallet(Wallet.createRandom().privateKey);
  w.setBal('bsc', usdt, wallet.address, 1000n * E18);
  w.x1Out = 100n * E18 + 3_511_957n;
  return { w, c, wallet, usdtx, router, client: new BridgeClient(w.options({ quoteTtlMs: 60_000 })) };
}
const x1Req = (sender: string) => ({ route: Route.BSC_USDT_TO_ONEUSD, amount: 100n * E18, sender, recipient: RECIPIENT });
const extraOf = (data: string) => String(bridgeI.parseTransaction({ data })!.args[6]);

test('CL X1 on the built-in testnet: quote (CL quoter, ts 200) -> CL router || 0xa026383e, preflight (CL whitelist, CL factory), send, handle, tracking by selector', async () => {
  const x = clX1World();
  const q = await x.client.quote(x1Req(x.wallet.address));
  const ed = extraOf(q.tx.data);
  assert.equal(ed.slice(0, 42).toLowerCase(), x.router.toLowerCase());
  assert.equal('0x' + ed.slice(42, 50), CL_EXACT_INPUT_SINGLE_SELECTOR);
  assert.equal(decodeX1Struct(ed).tickSpacing, 200);
  assert.deepEqual(x.w.clTicks, [200]);
  const pf = await x.client.preflight(q);
  assert.ok(pf.ok, JSON.stringify(pf.issues));
  assert.equal(x.w.clTicks[x.w.clTicks.length - 1], 200, 'preflight calls CL factory.getPool with tickSpacing 200');
  // the executor whitelist is checked for the CL router; whitelisting the (unused) V3 router does not satisfy it
  x.w.execWhitelist.delete(`one:${x.router.toLowerCase()}`);
  x.w.execWhitelist.add(`one:${x.c.one.swap!.v3SwapRouter!.toLowerCase()}`);
  assert.ok((await x.client.preflight(q)).issues.some((i) => i.code === 'EXECUTOR_NOT_WHITELISTED'));
  x.w.execWhitelist.add(`one:${x.router.toLowerCase()}`);
  x.w.poolMissing = true;
  assert.ok((await x.client.preflight(q)).issues.some((i) => i.code === 'POOL_NOT_FOUND'));
  x.w.poolMissing = false;

  const sent = await x.client.send(x.wallet, q);
  const handle = await sent.wait();
  assert.equal(handle.route, Route.BSC_USDT_TO_ONEUSD);
  assert.deepEqual([handle.expect.x1!.dex, handle.expect.x1!.tickSpacing], ['cl', 200]);
  assert.deepEqual(JSON.parse(JSON.stringify(handle)).expect.x1.tickSpacing, 200);

  const hub = x.c.one.bridge!;
  const idx = Number(handle.hop1.index);
  const EXEC = getAddress('0x00000000000000000000000000000000000000e1');
  const ev = (name: string, values: any[]) => { const e = bridgeI.encodeEventLog(name, values); return { address: hub, topics: e.topics as string[], data: e.data }; };
  const finalize = (selector: string) => {
    x.w.finalizeNext.set(`one:${x.c.bsc.chainId}`, BigInt(idx) + 1n);
    x.w.chains.one.mineLogs(RECIPIENT, hub, bridgeI.encodeFunctionData('finalizeBridgeBatch', [[], [], [], []]), [
      ev('ExtraCallExecuted', [x.c.bsc.chainId, idx, x.router, selector, true, 100n * E18, '0x' + toBeHex(99n * E18, 32).slice(2)]),
      ev('BridgeFinalized', [x.c.bsc.chainId, idx, x.usdtx, EXEC, 100n * E18, 1n]),
    ]);
  };
  finalize(CL_EXACT_INPUT_SINGLE_SELECTOR);
  const r = await x.client.trackOnce(handle);
  assert.equal(r.state, 'DELIVERED');
  assert.equal(r.hops[0].amount, (99n * E18).toString());
  // CL detail: the decoded tick spacing, no (placeholder) fee
  const d = r.hops[0].detail as any;
  assert.deepEqual([d.dex, d.tickSpacing, 'fee' in d], ['cl', 200, false]);

  // V3 handles keep their JSON shape
  const v = x1World();
  const vh = await (await v.client.send(v.wallet, await v.client.quote(x1Req(v.wallet.address)))).wait();
  assert.equal('dex' in vh.expect.x1!, false);
  assert.equal('tickSpacing' in vh.expect.x1!, false);
});

test('CL X1: a partial fill (the CL quote stops at the price limit) is refused with X1_PARTIAL_FILL', async () => {
  const x = clX1World();
  x.w.x1PriceAfter = MIN_SQRT_PLUS_1;
  await assert.rejects(() => x.client.quote(x1Req(x.wallet.address)), (e: any) => e instanceof PreflightError && e.issues.some((i: any) => i.code === 'X1_PARTIAL_FILL'));
});

test('CL X1: a testnet without its CL x1Pool / router / quoter / factory is refused at the config gate, naming the path of the active dex', async () => {
  for (const key of ['x1Pool', 'swapRouter', 'quoterV2', 'factory'] as const) {
    const nd = structuredClone(getNetworksData()) as NetworksData;
    (nd.networks.testnet.chains.one.swap!.cl as any)[key] = null;
    const w = World.testnet(nd);
    const c = new BridgeClient(w.options());
    await assert.rejects(() => c.quote(x1Req(RECIPIENT)), (e: any) => e instanceof AddressNotConfiguredError && e.field === `one.swap.cl.${key}`, key);
  }
});

test('CL X1: the other DEX selector is refused (decoders, inference, client binding)', async () => {
  const cl = clX1World();
  const v3 = x1World();
  const clQ = await cl.client.quote(x1Req(cl.wallet.address));
  const v3Q = await v3.client.quote(x1Req(v3.wallet.address));
  const clED = extraOf(clQ.tx.data), v3ED = extraOf(v3Q.tx.data);
  assert.throws(() => checkX1(cl.w.net, v3ED, 100n * E18), (e: any) => e instanceof UnsupportedRouteError && /configured dex is "cl"/.test(e.message));
  assert.throws(() => checkX1(v3.w.net, clED, 100n * E18), (e: any) => e instanceof UnsupportedRouteError && /configured dex is "v3"/.test(e.message));
  // a CL call re-targeted at the V3 router is still refused (selector / dex mismatch), also at receipt inference
  const retarget = v3.router + clED.slice(42);
  assert.throws(() => checkX1(v3.w.net, retarget, 100n * E18), (e: any) => e instanceof UnsupportedRouteError && /dex/.test(e.message));
  const e = bridgeI.encodeEventLog('BridgeInitiated', [v3.c.one.chainId, 0, v3.c.bsc.tokens.USDT!.address, v3.usdtx, v3.wallet.address, RECIPIENT, 100n * E18, 0n, 0n, retarget, 1n]);
  const h = v3.w.chains.bsc.mineLogs(v3.wallet.address, v3.c.bsc.bridge!, '0x', [{ address: v3.c.bsc.bridge!, topics: e.topics as string[], data: e.data }]);
  await assert.rejects(() => v3.client.handleFromTx('bsc', h), (err: any) => err instanceof UnsupportedRouteError && /dex/.test(err.message));
  // client binding: a CL quote handed to a V3 client and vice versa
  await assert.rejects(() => v3.client.send(v3.wallet, clQ), NetworkMismatchError);
  await assert.rejects(() => cl.client.send(cl.wallet, v3Q), NetworkMismatchError);
  // a CL quote whose extraData was re-encoded with the V3 selector (same router) or another tickSpacing is refused by the CL client's binding check
  const p = decodeX1Struct(clED);
  const base = { router: cl.router, tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: 0, recipient: p.recipient, deadline: BigInt(p.deadline), amountIn: BigInt(p.amountIn), amountOutMinimum: BigInt(p.amountOutMinimum) };
  const rewrap = (extraData: string) => {
    const a = bridgeI.decodeFunctionData('bridgeToken', clQ.tx.data);
    const data = bridgeI.encodeFunctionData('bridgeToken', [a[0], a[1], a[2], a[3], a[4], a[5], extraData]);
    return sealForTest({ ...clQ, tx: { ...clQ.tx, data }, details: { ...clQ.details, extraData }, match: { ...clQ.match, extraDataHash: keccak256(extraData) } as Quote['match'] });
  };
  assert.throws(() => cl.client.buildTx(rewrap(encodeX1ExtraData(base))), (err: any) => err instanceof NetworkMismatchError && /selector/.test(err.scope));
  assert.throws(() => cl.client.buildTx(rewrap(encodeX1ExtraData({ ...base, dex: 'cl', tickSpacing: 60 }))), (err: any) => err instanceof NetworkMismatchError && /tickSpacing/.test(err.scope));
});

test('X1 on V3 keeps the factory optional (a null v3Factory still quotes), while CL refuses it', async () => {
  const nd = structuredClone(getNetworksData()) as NetworksData;
  nd.networks.mainnet.chains.one.swap!.v3Factory = null;
  const w = new World('mainnet', nd);
  const c = w.net.chains;
  const usdt = c.bsc.tokens.USDT!.address, usdtx = c.one.tokens.USDTx!.address;
  w.setPair('bsc', c.one.chainId, usdt, usdtx, true);
  w.setFee('bsc', c.one.chainId, usdt, { min: 5n * E18, nf: 0n, rate: 0n });
  w.x1Out = 100n * E18 + 3_511_957n;
  const q = await new BridgeClient(w.options()).quote(x1Req(RECIPIENT));
  assert.equal(q.kind, 'x1');
});

test('dex: an explicit null / invalid swap.dex is refused (default v3 only when the key is absent); a cl dex with a null cl block is refused at the config gate', async () => {
  const nd = structuredClone(getNetworksData()) as NetworksData;
  const sw = nd.networks.mainnet.chains.one.swap as any;
  assert.equal(dexOf(nd.networks.mainnet), 'v3');
  for (const bad of [null, undefined, '', 'v4']) {
    sw.dex = bad;
    assert.throws(() => dexOf(nd.networks.mainnet), RangeError, `dex ${String(bad)}`);
    assert.throws(() => new BridgeClient({ network: 'mainnet', networksData: nd, providers: {} as any }), RangeError, `client ${String(bad)}`);
  }
  delete sw.dex;
  assert.equal(dexOf(nd.networks.mainnet), 'v3');
  const t = structuredClone(getNetworksData()) as NetworksData;
  t.networks.testnet.chains.one.swap!.cl = null;
  const c = new BridgeClient(new World('testnet', t).options());
  await assert.rejects(() => c.quote(x1Req(RECIPIENT)), (e: any) => e instanceof AddressNotConfiguredError && /^one\.swap\.cl\./.test(e.field));
});

test('preflight: a CL network without its factory reports a POOL_NOT_FOUND error (not ok); V3 keeps the silent skip', async () => {
  const x = clX1World();
  const q = await x.client.quote(x1Req(x.wallet.address));
  const nd = structuredClone(getNetworksData()) as NetworksData;
  nd.networks.testnet.chains.one.swap!.cl!.factory = null;
  const noFactory = new BridgeClient(x.w.options({ networksData: nd, quoteTtlMs: 60_000 }));
  const pf = await noFactory.preflight(q);
  assert.equal(pf.ok, false);
  assert.ok(pf.issues.some((i) => i.code === 'POOL_NOT_FOUND' && /CL factory not configured/.test(i.message)), JSON.stringify(pf.issues));

  const v = x1World();
  const vq = await v.client.quote(x1Req(v.wallet.address));
  const vd = structuredClone(getNetworksData()) as NetworksData;
  vd.networks.mainnet.chains.one.swap!.v3Factory = null;
  const vpf = await new BridgeClient(v.w.options({ networksData: vd, quoteTtlMs: 60_000 })).preflight(vq);
  assert.ok(!vpf.issues.some((i) => i.code === 'POOL_NOT_FOUND'), JSON.stringify(vpf.issues));
});
