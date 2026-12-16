package bridgesdk

// Slipstream CL (dex "cl") support for X1: encoding vectors cross-checked against `cast calldata`, config defaulting, the X1 flow through the fake
// RPC world on the built-in testnet configuration, and the rejection of the other DEX's selector.

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// Expected calldata produced with foundry `cast calldata` (A = 0x11..11, B = 0x22..22, C = 0x33..33, deadline 1800000000, amountIn 100e18,
// amountOutMinimum 99e18, quote amountIn 1e18). Do not regenerate them with the SDK encoders.
const (
	// cast calldata 'exactInputSingle((address,address,int24,address,uint256,uint256,uint256,uint160))' '(A,B,200,C,1800000000,100e18,99e18,0)'
	castCLExactInputSingle200 = "0xa026383e0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000000000c80000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000"
	// same with tickSpacing -8388608 (int24 min)
	castCLExactInputSingleMin = "0xa026383e00000000000000000000000011111111111111111111111111111111111111110000000000000000000000002222222222222222222222222222222222222222ffffffffffffffffffffffffffffffffffffffffffffffffffffffffff8000000000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000"
	// same with tickSpacing 8388607 (int24 max)
	castCLExactInputSingleMax = "0xa026383e0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000007fffff0000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000"
	// cast calldata 'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))' '(A,B,500,C,1800000000,100e18,99e18,0)'
	castV3ExactInputSingle500 = "0x414bf3890000000000000000000000001111111111111111111111111111111111111111000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000000001f40000000000000000000000003333333333333333333333333333333333333333000000000000000000000000000000000000000000000000000000006b49d2000000000000000000000000000000000000000000000000056bc75e2d631000000000000000000000000000000000000000000000000000055de6a779bbac00000000000000000000000000000000000000000000000000000000000000000000"
	// cast calldata 'quoteExactInputSingle((address,address,uint256,int24,uint160))' '(A,B,1e18,200,0)'
	castCLQuote200 = "0x9e7defe6000000000000000000000000111111111111111111111111111111111111111100000000000000000000000022222222222222222222222222222222222222220000000000000000000000000000000000000000000000000de0b6b3a764000000000000000000000000000000000000000000000000000000000000000000c80000000000000000000000000000000000000000000000000000000000000000"
	// same with tickSpacing -1
	castCLQuoteNeg1 = "0x9e7defe6000000000000000000000000111111111111111111111111111111111111111100000000000000000000000022222222222222222222222222222222222222220000000000000000000000000000000000000000000000000de0b6b3a7640000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff0000000000000000000000000000000000000000000000000000000000000000"
)

var (
	vecA = common.HexToAddress("0x1111111111111111111111111111111111111111")
	vecB = common.HexToAddress("0x2222222222222222222222222222222222222222")
	vecC = common.HexToAddress("0x3333333333333333333333333333333333333333")
)

func hexOf(b []byte) string { return "0x" + hex.EncodeToString(b) }

func TestCLSelectorsAndABI(t *testing.T) {
	for name, c := range map[string]struct {
		got  [4]byte
		want string
	}{
		"V3 exactInputSingle":      {ExactInputSingleSelector, "0x414bf389"},
		"CL exactInputSingle":      {CLExactInputSingleSelector, "0xa026383e"},
		"CL quoteExactInputSingle": {CLQuoteExactInputSingleSelector, "0x9e7defe6"},
		"clRouter ABI":             {[4]byte(clRouterABI.Methods["exactInputSingle"].ID), "0xa026383e"},
		"clQuoter ABI":             {[4]byte(clQuoterABI.Methods["quoteExactInputSingle"].ID), "0x9e7defe6"},
		"clFactory ABI":            {[4]byte(clFactoryABI.Methods["getPool"].ID), "0x28af8d0b"},
		"clPool tickSpacing ABI":   {[4]byte(clPoolABI.Methods["tickSpacing"].ID), "0xd0c93a7c"},
	} {
		if hexOf(c.got[:]) != c.want {
			t.Errorf("%s: %s != %s", name, hexOf(c.got[:]), c.want)
		}
	}
}

func TestCLEncodingVectorsMatchCast(t *testing.T) {
	x1 := func(dex DexKind, fee uint32, ts int32) string {
		b, err := EncodeX1ExtraData(X1Input{Router: vecC, TokenIn: vecA, TokenOut: vecB, Fee: fee, Recipient: vecC, Deadline: 1_800_000_000, AmountIn: n18(100), AmountOutMinimum: n18(99), Dex: dex, TickSpacing: ts})
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(b[:20], vecC.Bytes()) {
			t.Fatal("extraData must start with the router")
		}
		return hexOf(b[20:])
	}
	for name, c := range map[string]struct{ got, want string }{
		"CL exactInputSingle ts=200":      {x1(DexCL, 0, 200), castCLExactInputSingle200},
		"CL exactInputSingle ts=int24min": {x1(DexCL, 0, MinInt24), castCLExactInputSingleMin},
		"CL exactInputSingle ts=int24max": {x1(DexCL, 0, MaxInt24), castCLExactInputSingleMax},
		"V3 exactInputSingle fee=500":     {x1(DexV3, 500, 0), castV3ExactInputSingle500},
		"default dex is V3":               {x1("", 500, 0), castV3ExactInputSingle500},
	} {
		if c.got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", name, c.got, c.want)
		}
	}
	q := func(ts int64) string {
		b, err := clQuoterABI.Pack("quoteExactInputSingle", clQuoteArgs{vecA, vecB, e18, big.NewInt(ts), new(big.Int)})
		if err != nil {
			t.Fatal(err)
		}
		return hexOf(b)
	}
	if q(200) != castCLQuote200 || q(-1) != castCLQuoteNeg1 {
		t.Fatalf("CL quoteExactInputSingle vectors differ from cast:\n%s\n%s", q(200), q(-1))
	}
	// the int24 range is enforced, never truncated
	for _, ts := range []int32{MaxInt24 + 1, MinInt24 - 1} {
		if _, err := EncodeX1ExtraData(X1Input{Router: vecC, TokenIn: vecA, TokenOut: vecB, Recipient: vecC, AmountIn: e18, AmountOutMinimum: e18, Dex: DexCL, TickSpacing: ts}); err == nil {
			t.Errorf("X1 tickSpacing %d must be refused", ts)
		}
	}
	if _, err := EncodeX1ExtraData(X1Input{Router: vecC, TokenIn: vecA, TokenOut: vecB, Recipient: vecC, AmountIn: e18, AmountOutMinimum: e18, Dex: "v4"}); err == nil {
		t.Error("an unknown dex must be refused")
	}
	// the destination-swap helper stays Uniswap V3 only
	if _, err := EncodeDestSwapExtraData(DestSwapInput{X1Input: X1Input{Router: vecC, TokenIn: vecA, TokenOut: vecB, Recipient: vecC, AmountIn: e18, AmountOutMinimum: e18, Dex: DexCL, TickSpacing: 200}}); err == nil {
		t.Error("the destination swap must refuse dex cl")
	}
	// structural decoding: a negative / zero tickSpacing is not a real pool
	neg, _ := hex.DecodeString(strings.TrimPrefix(castCLExactInputSingleMin, "0x"))
	if _, _, err := decodeX1Struct(append(vecC.Bytes(), neg...)); err == nil || !strings.Contains(err.Error(), "tickSpacing") {
		t.Fatalf("a negative tickSpacing must fail structural X1 decoding, got %v", err)
	}
	ok, _ := hex.DecodeString(strings.TrimPrefix(castCLExactInputSingle200, "0x"))
	x, _, err := decodeX1Struct(append(vecC.Bytes(), ok...))
	if err != nil || x.Dex != DexCL || x.TickSpacing == nil || *x.TickSpacing != 200 || x.Fee != 0 {
		t.Fatalf("CL decode: %+v %v", x, err)
	}
}

func TestDexConfigDefaulting(t *testing.T) {
	main, _ := GetNetwork(Mainnet)
	test, _ := GetNetwork(Testnet)
	if d, err := main.Dex(); err != nil || d != DexV3 || main.Chains[ChainOne].Swap.Dex != "" || main.Chains[ChainOne].Swap.CL != nil {
		t.Fatalf("mainnet has no dex key and must default to v3: %v %v", d, err)
	}
	if d, err := test.Dex(); err != nil || d != DexCL {
		t.Fatalf("testnet uses Slipstream CL: %v %v", d, err)
	}
	cl := test.Chains[ChainOne].Swap.CL
	if cl == nil || cl.SwapRouter == nil || cl.QuoterV2 == nil || cl.Factory == nil || cl.X1Pool == nil || cl.X1Pool.TickSpacing != 200 {
		t.Fatalf("testnet cl block: %+v", cl)
	}
	if test.Chains[ChainOne].Swap.X1Pool != nil || test.Chains[ChainOne].Tokens["ONEUSD"] == nil {
		t.Fatal("testnet keeps no V3 x1Pool and has ONEUSD")
	}
	if v := test.ConfigValue("one.swap.cl.swapRouter"); v == nil || *v != *cl.SwapRouter {
		t.Fatal("ConfigValue one.swap.cl.swapRouter")
	}
	if v := test.ConfigValue("one.swap.cl.x1Pool"); v == nil || *v != cl.X1Pool.Pool {
		t.Fatal("ConfigValue one.swap.cl.x1Pool")
	}
	if main.ConfigValue("one.swap.cl.swapRouter") != nil {
		t.Fatal("unset CL values resolve to nil")
	}
	// X3 keeps the top-level SwapBridgeRouter on both networks
	if test.Chains[ChainOne].Swap.SwapBridgeRouter == nil || main.Chains[ChainOne].Swap.SwapBridgeRouter == nil {
		t.Fatal("swapBridgeRouter stays top-level")
	}
	// a V3 swap block without dex / cl keeps its JSON shape
	raw, _ := json.Marshal(main.Chains[ChainOne].Swap)
	if strings.Contains(string(raw), `"dex"`) || strings.Contains(string(raw), `"cl"`) {
		t.Fatalf("V3 swap JSON gained keys: %s", raw)
	}
	// an unknown dex is refused when the client is created
	bad := deepCopyNet(t, main)
	bad.Chains[ChainOne].Swap.Dex = "v4"
	if _, err := NewClient(ctx, Mainnet, &ClientOptions{Networks: bad}); err == nil || !strings.Contains(err.Error(), "dex") {
		t.Fatalf("unknown dex must fail NewClient, got %v", err)
	}
}

// clX1World: the built-in testnet (dex "cl") with the X1 prerequisites: USDT pair, executor whitelist of the CL router, funded sender.
func clX1World(t *testing.T) (*world, *ecdsa.PrivateKey, common.Address, *Client) {
	w := testnetWorld(t)
	ch := w.net.Chains
	hubID := ch[ChainOne].ChainID
	usdt, usdtx := tok(w, ChainBSC, "USDT"), tok(w, ChainOne, "USDTx")
	w.setPair(ChainBSC, hubID, usdt, usdtx, true)
	w.setFee(ChainBSC, hubID, usdt, n18(5), new(big.Int), new(big.Int))
	w.whitelist[key(ChainOne, *ch[ChainOne].Swap.CL.SwapRouter)] = true
	k, a := w.fundedWallet()
	w.setBal(ChainBSC, usdt, a, n18(1000))
	w.x1Out = add(n18(100), big.NewInt(3_511_957))
	return w, k, a, w.client()
}

func TestCLX1Flow(t *testing.T) {
	w, k, a, c := clX1World(t)
	clRouter := common.HexToAddress(*w.net.Chains[ChainOne].Swap.CL.SwapRouter)
	q := mustQuote(t, c, x1Req(a, SwapOptions{}))
	ed := decBridge(t, q.Tx.Data)[6].([]byte)
	if !bytes.Equal(ed[:20], clRouter.Bytes()) || !bytes.Equal(ed[20:24], CLExactInputSingleSelector[:]) {
		t.Fatalf("CL X1 extraData must be CL router || 0xa026383e, got %x", ed[:24])
	}
	x, _, err := decodeX1Struct(ed)
	if err != nil || x.Dex != DexCL || *x.TickSpacing != 200 || x.AmountIn != q.Value.String() {
		t.Fatalf("decoded CL X1: %+v %v", x, err)
	}
	if len(w.clTicks) != 1 || w.clTicks[0] != 200 {
		t.Fatalf("the CL quoter must be called with tickSpacing 200, got %v", w.clTicks)
	}
	accepted(t, q, "CL X1")
	pf, err := c.Preflight(ctx, q)
	if err != nil || !pf.OK {
		t.Fatalf("preflight: %+v %v", pf, err)
	}
	if w.clTicks[len(w.clTicks)-1] != 200 {
		t.Fatal("preflight must call CL factory.getPool with tickSpacing 200")
	}
	// the executor whitelist is checked for the CL router (and its CL selector)
	delete(w.whitelist, key(ChainOne, clRouter))
	if pf, _ = c.Preflight(ctx, q); !hasIssue(pf, "EXECUTOR_NOT_WHITELISTED") {
		t.Fatal("missing EXECUTOR_NOT_WHITELISTED for the CL router")
	}
	// the V3 router of the same config is not what X1 targets on a CL network
	w.whitelist[key(ChainOne, *w.net.Chains[ChainOne].Swap.V3SwapRouter)] = true
	if pf, _ = c.Preflight(ctx, q); !hasIssue(pf, "EXECUTOR_NOT_WHITELISTED") {
		t.Fatal("whitelisting the (unused) V3 router must not satisfy the CL X1 preflight")
	}
	w.whitelist[key(ChainOne, clRouter)] = true
	w.poolMissing = true
	if pf, _ = c.Preflight(ctx, q); !hasIssue(pf, "POOL_NOT_FOUND") {
		t.Fatal("missing POOL_NOT_FOUND from the CL factory")
	}
	w.poolMissing = false

	sent, err := c.Send(ctx, w.signer(k, ChainBSC), q, SendOptions{})
	if err != nil {
		t.Fatal(err)
	}
	h, err := c.HandleFromTx(ctx, 97, sent.Hash, nil)
	if err != nil || h.Route != RouteBSCUSDTToONEUSD || h.Expect.X1 == nil || h.Expect.X1.Dex != DexCL || h.Expect.X1.TickSpacing == nil || *h.Expect.X1.TickSpacing != 200 {
		t.Fatalf("CL X1 handle: %+v %v", h, err)
	}
	raw, _ := json.Marshal(h.Expect.X1)
	if !strings.Contains(string(raw), `"dex":"cl"`) || !strings.Contains(string(raw), `"tickSpacing":200`) {
		t.Fatalf("CL X1 handle JSON: %s", raw)
	}
	var rt TransferHandle
	hraw, _ := json.Marshal(h)
	if err := json.Unmarshal(hraw, &rt); err != nil || rt.Expect.X1.Dex != DexCL || *rt.Expect.X1.TickSpacing != 200 {
		t.Fatalf("CL handle JSON round-trip: %v", err)
	}

	// tracking: the hub's ExtraCallExecuted must be the CL selector on the CL router
	tx := newTx()
	s := map[common.Hash]string{tx: sel("finalizeBridgeBatch")}
	ret := common.LeftPadBytes(n18(9).Bytes(), 32)
	amt := bigOf(h.Expect.X1.AmountIn)
	in := func(selector [4]byte) classifyInput {
		return classifyInput{kind: HopX1, selectorOf: selOf(s), hub: hubAddr, x1: h.Expect.X1, logs: []RawLog{
			finalizedLog(t, 56, 0, tx, 0, amt, usdtxAdr, recipient), extraLogTo(t, 56, 0, true, amt, ret, tx, 1, clRouter, selector)}}
	}
	if r := clsIn(t, in(CLExactInputSingleSelector)); r.state != StateDelivered || r.amount != n18(9).String() {
		t.Fatalf("CL X1 delivered: %+v", r)
	} else if _, hasFee := r.detail["fee"]; r.detail["dex"] != "cl" || r.detail["tickSpacing"] != "200" || hasFee {
		t.Fatalf("CL X1 detail must carry dex/tickSpacing and no fee: %v", r.detail)
	}
	if r := clsIn(t, in(ExactInputSingleSelector)); r.state != StateProcessedUnverified {
		t.Fatalf("a V3 selector on a CL handle must not count as delivered: %+v", r)
	}

	// V3 handles keep their JSON shape (no dex / tickSpacing)
	vw, vk, va, vc := x1WorldFor(t)
	vs, err := vc.Send(ctx, vw.signer(vk, ChainBSC), mustQuote(t, vc, x1Req(va, SwapOptions{})), SendOptions{})
	if err != nil {
		t.Fatal(err)
	}
	vh, err := vc.HandleFromTx(ctx, 56, vs.Hash, nil)
	if err != nil {
		t.Fatal(err)
	}
	vraw, _ := json.Marshal(vh.Expect.X1)
	if strings.Contains(string(vraw), "dex") || strings.Contains(string(vraw), "tickSpacing") {
		t.Fatalf("V3 X1 handle JSON changed: %s", vraw)
	}
}

func TestCLX1PartialFillIsRefused(t *testing.T) {
	for _, p := range []*big.Int{atMin, atMax} {
		w, _, a, c := clX1World(t)
		w.x1PriceAfter = p
		_, err := c.Quote(ctx, x1Req(a, SwapOptions{}))
		pe, ok := err.(*PreflightError)
		if !ok || !hasCode(pe, "X1_PARTIAL_FILL") {
			t.Fatalf("want X1_PARTIAL_FILL from the CL quoter, got %v", err)
		}
	}
}

func TestCLWrongSelectorRejected(t *testing.T) {
	clw, _, ca, clc := clX1World(t)
	v3w, _, va, v3c := x1WorldFor(t)
	clQ := mustQuote(t, clc, x1Req(ca, SwapOptions{}))
	v3Q := mustQuote(t, v3c, x1Req(va, SwapOptions{}))
	clED := decBridge(t, clQ.Tx.Data)[6].([]byte)
	v3ED := decBridge(t, v3Q.Tx.Data)[6].([]byte)
	// handle build / inference decoders: the other DEX's selector is refused with a clear message
	if _, err := checkX1Net(clw.net, v3ED, v3Q.Value); err == nil || !strings.Contains(err.Error(), `configured dex is "cl"`) {
		t.Fatalf("V3 extraData against a CL config: %v", err)
	}
	if _, err := checkX1Net(v3w.net, clED, clQ.Value); err == nil || !strings.Contains(err.Error(), `configured dex is "v3"`) {
		t.Fatalf("CL extraData against a V3 config: %v", err)
	}
	// CL selector re-targeted at the V3 config's own router: still refused (selector / dex mismatch)
	v3Router := common.HexToAddress(*v3w.net.Chains[ChainOne].Swap.V3SwapRouter)
	retarget := append(append([]byte{}, v3Router.Bytes()...), clED[20:]...)
	var ur *UnsupportedRouteError
	if _, err := checkX1Net(v3w.net, retarget, clQ.Value); !errors.As(err, &ur) || !strings.Contains(err.Error(), "dex") {
		t.Fatalf("CL call on the V3 router: %v", err)
	}
	// inference from a receipt: a CL exactInputSingle to the V3 router of a V3 client is unsupported
	bsc := v3w.chains[ChainBSC]
	bridge := common.HexToAddress(*v3w.net.Chains[ChainBSC].Bridge)
	txh := bsc.mineLogs(bridge, nil, []types.Log{biLog(t, v3w.net.Chains[ChainOne].ChainID, 0, va, retarget, bridge, clQ.Value)})
	if _, err := v3c.HandleFromTx(ctx, 56, txh, nil); !errors.As(err, &ur) || !strings.Contains(err.Error(), "dex") {
		t.Fatalf("inference must refuse the CL selector on a V3 client: %v", err)
	}
	// client binding: a CL quote given to a V3 client (and vice versa) is a configuration mismatch
	if _, _, _, _, _, err := v3c.BuildTx(clQ); !isMismatch(err) {
		t.Fatalf("CL quote on a V3 client: %v", err)
	}
	if _, _, _, _, _, err := clc.BuildTx(v3Q); !isMismatch(err) {
		t.Fatalf("V3 quote on a CL client: %v", err)
	}
	// a CL client whose quote extraData was re-encoded with the V3 selector (same router) is refused by the binding check
	clRouter := common.HexToAddress(*clw.net.Chains[ChainOne].Swap.CL.SwapRouter)
	p, _ := decodeX1Call(clED)
	asV3, _ := EncodeX1ExtraData(X1Input{Router: clRouter, TokenIn: p.TokenIn, TokenOut: p.TokenOut, Fee: 0, Recipient: p.Recipient, Deadline: p.Deadline.Uint64(), AmountIn: p.AmountIn, AmountOutMinimum: p.AmountOutMinimum})
	if _, _, _, _, _, err := clc.BuildTx(withExtra(t, clQ, asV3)); !isMismatch(err) || !strings.Contains(err.Error(), "selector") {
		t.Fatalf("V3 selector on a CL client: %v", err)
	}
	// a CL client rejects a CL quote whose tickSpacing differs from the configured pool's (binding)
	ts, _ := EncodeX1ExtraData(X1Input{Router: clRouter, TokenIn: p.TokenIn, TokenOut: p.TokenOut, Recipient: p.Recipient, Deadline: p.Deadline.Uint64(), AmountIn: p.AmountIn, AmountOutMinimum: p.AmountOutMinimum, Dex: DexCL, TickSpacing: 60})
	if _, _, _, _, _, err := clc.BuildTx(withExtra(t, clQ, ts)); !isMismatch(err) || !strings.Contains(err.Error(), "tickSpacing") {
		t.Fatalf("tickSpacing 60 on a CL client configured for 200: %v", err)
	}
}

// X1 on V3 keeps the factory optional (a nil V3Factory still quotes); CL requires it (see TestConfigGateRefusesNullRoutesBeforeAnyRPC).
func TestV3X1KeepsTheFactoryOptional(t *testing.T) {
	w, _, a, _ := x1WorldFor(t)
	nd := deepCopyNet(t, w.net)
	nd.Chains[ChainOne].Swap.V3Factory = nil
	o := w.opts()
	o.Networks = nd
	c, err := NewClient(ctx, Mainnet, o)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Quote(ctx, x1Req(a, SwapOptions{})); err != nil {
		t.Fatalf("a V3 X1 quote without the factory must still work: %v", err)
	}
}

// An explicit dex that is null / "" / unknown is refused when the networks JSON is decoded; the default v3 applies only when the key is absent.
func TestExplicitInvalidDexIsRefusedAtDecode(t *testing.T) {
	var sw SwapConfig
	if err := json.Unmarshal([]byte(`{"v3SwapRouter":null}`), &sw); err != nil || sw.DexKind() != DexV3 {
		t.Fatalf("an absent dex defaults to v3: %v %q", err, sw.DexKind())
	}
	for _, in := range []string{`{"dex":null}`, `{"dex":""}`, `{"dex":"v4"}`, `{"dex":3}`} {
		var s SwapConfig
		if err := json.Unmarshal([]byte(in), &s); err == nil || !strings.Contains(err.Error(), "dex") {
			t.Fatalf("%s must be refused, got %v", in, err)
		}
	}
	for _, in := range []string{`{"dex":"v3"}`, `{"dex":"cl"}`} {
		var s SwapConfig
		if err := json.Unmarshal([]byte(in), &s); err != nil {
			t.Fatalf("%s: %v", in, err)
		}
	}
	// the embedded network data still decodes and round-trips
	built, _ := GetNetwork(Testnet)
	if d, err := built.Dex(); err != nil || d != DexCL {
		t.Fatalf("testnet dex: %v %v", d, err)
	}
	copyNet := deepCopyNet(t, built)
	if d, _ := copyNet.Dex(); d != DexCL {
		t.Fatal("round trip lost the dex")
	}
}

// Preflight on a CL quote whose network config has no factory: POOL_NOT_FOUND error (not OK). V3 keeps the silent skip.
func TestPreflightCLWithoutFactoryIsAnError(t *testing.T) {
	w, _, a, c := clX1World(t)
	q := mustQuote(t, c, x1Req(a, SwapOptions{}))
	nd := deepCopyNet(t, w.net)
	nd.Chains[ChainOne].Swap.CL.Factory = nil
	o := w.opts()
	o.Networks = nd
	nc, err := NewClient(ctx, Testnet, o)
	if err != nil {
		t.Fatal(err)
	}
	pf, err := nc.Preflight(ctx, q)
	if err != nil || pf.OK || !hasIssue(pf, "POOL_NOT_FOUND") {
		t.Fatalf("CL without factory must report POOL_NOT_FOUND: %+v %v", pf, err)
	}

	vw, _, va, vc := x1WorldFor(t)
	vq := mustQuote(t, vc, x1Req(va, SwapOptions{}))
	vnd := deepCopyNet(t, vw.net)
	vnd.Chains[ChainOne].Swap.V3Factory = nil
	vo := vw.opts()
	vo.Networks = vnd
	vnc, err := NewClient(ctx, Mainnet, vo)
	if err != nil {
		t.Fatal(err)
	}
	if vpf, err := vnc.Preflight(ctx, vq); err != nil || hasIssue(vpf, "POOL_NOT_FOUND") {
		t.Fatalf("V3 without factory keeps the silent skip: %+v %v", vpf, err)
	}
}

// Decoding a swap block into an existing value merges like encoding/json (omitted fields keep their value, nested objects merge), and a failed
// decode leaves the receiver, and every value sharing its pointers, untouched.
func TestSwapConfigUnmarshalMergesAndNeverWritesThroughOnFailure(t *testing.T) {
	main, _ := GetNetwork(Mainnet)
	fresh := func() *SwapConfig { return deepCopyNet(t, main).Chains[ChainOne].Swap }
	orig := fresh()

	sw := fresh()
	if err := json.Unmarshal([]byte(`{"x1Pool":{"fee":500}}`), sw); err != nil {
		t.Fatal(err)
	}
	if sw.X1Pool == nil || sw.X1Pool.Fee != 500 || sw.X1Pool.Pool != orig.X1Pool.Pool || sw.X1Pool.TokenIn != orig.X1Pool.TokenIn || sw.X1Pool.TokenOut != orig.X1Pool.TokenOut {
		t.Fatalf("a fee-only patch must keep the pool address and tokens: %+v", sw.X1Pool)
	}

	sw = fresh()
	if err := json.Unmarshal([]byte(`{"x1Pool":null}`), sw); err != nil {
		t.Fatal(err)
	}
	if sw.X1Pool != nil || *sw.V3SwapRouter != *orig.V3SwapRouter || *sw.QuoterV2 != *orig.QuoterV2 || *sw.V3Factory != *orig.V3Factory ||
		*sw.SwapBridgeRouter != *orig.SwapBridgeRouter || sw.DexKind() != DexV3 {
		t.Fatalf("x1Pool:null must only clear the pool: %+v", sw)
	}

	sw = fresh()
	before := *sw.SwapBridgeRouter
	ptr := sw.SwapBridgeRouter
	if err := json.Unmarshal([]byte(`{"dex":null,"swapBridgeRouter":"0x0000000000000000000000000000000000000abc"}`), sw); err == nil {
		t.Fatal("an explicit null dex must be refused")
	}
	if sw.SwapBridgeRouter != ptr || *sw.SwapBridgeRouter != before || *ptr != before {
		t.Fatalf("a failed decode must leave the receiver and the string it points to untouched: %q", *sw.SwapBridgeRouter)
	}

	sw = fresh()
	shared := sw.SwapBridgeRouter
	old := *shared
	if err := json.Unmarshal([]byte(`{"swapBridgeRouter":"0x0000000000000000000000000000000000000abc"}`), sw); err != nil {
		t.Fatal(err)
	}
	if *sw.SwapBridgeRouter != "0x0000000000000000000000000000000000000abc" || *shared != old {
		t.Fatalf("decoding must not write through a shared pointer: shared=%q new=%q", *shared, *sw.SwapBridgeRouter)
	}
}

// The exported SwapView resolves the active DEX: CL contracts + tickSpacing on testnet, V3 contracts + fee on mainnet, an error for an invalid dex.
func TestExportedSwapView(t *testing.T) {
	tn, err := GetNetwork("testnet")
	if err != nil {
		t.Fatal(err)
	}
	v, err := tn.SwapView()
	if err != nil {
		t.Fatal(err)
	}
	if v.Dex != DexCL || !strings.EqualFold(v.Router, "0x5F6B5E31E329700176d531333E6B9fc1eC7BA107") || !strings.EqualFold(v.Quoter, "0x0Ab6d60565158F791CA08eFc6F95333F0f10851b") ||
		!strings.EqualFold(v.Factory, "0x38C3a5c6f5A1607f0438420B44f9a197940f9A3c") || !strings.EqualFold(v.Pool, "0x83c082f35EAb5BF910E241DA1e745f41362a8842") || v.TickSpacing != 200 || v.Fee != 0 {
		t.Fatalf("testnet SwapView = %+v", v)
	}
	mn, err := GetNetwork("mainnet")
	if err != nil {
		t.Fatal(err)
	}
	m, err := mn.SwapView()
	if err != nil {
		t.Fatal(err)
	}
	if m.Dex != DexV3 || !strings.EqualFold(m.Router, *mn.Chains[ChainOne].Swap.V3SwapRouter) || !strings.EqualFold(m.Pool, mn.Chains[ChainOne].Swap.X1Pool.Pool) || m.TickSpacing != 0 || m.Fee != 0 {
		t.Fatalf("mainnet SwapView = %+v", m)
	}
	var bad NetworkData // an independent copy: GetNetwork returns the shared built-in configuration
	raw, err := json.Marshal(mn)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &bad); err != nil {
		t.Fatal(err)
	}
	bad.Chains[ChainOne].Swap.Dex = "uniswap"
	if _, err := bad.SwapView(); err == nil {
		t.Fatal("an invalid dex must be an error")
	}
}
