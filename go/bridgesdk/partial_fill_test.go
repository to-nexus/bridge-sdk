package bridgesdk

// Partial fills: a quote whose swap would stop at the price limit (pool liquidity ran out) is refused before anything is signed, and the
// destination-swap helper wraps a native-input swap in multicall(..., refundETH) so unused native value never stays on the router.

import (
	"bytes"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

var (
	atMin = new(big.Int).Add(MinSqrtRatio, big.NewInt(1))
	atMax = new(big.Int).Sub(MaxSqrtRatio, big.NewInt(1))
)

func TestHitsPriceLimit(t *testing.T) {
	if !HitsPriceLimit(atMin) || !HitsPriceLimit(atMax) {
		t.Fatal("both substituted limits must count")
	}
	q96, _ := new(big.Int).SetString("79228162514264337593543950336", 10)
	for _, p := range []*big.Int{nil, new(big.Int), MinSqrtRatio, MaxSqrtRatio, new(big.Int).Add(atMin, big.NewInt(1)), new(big.Int).Sub(atMax, big.NewInt(1)), q96} {
		if HitsPriceLimit(p) {
			t.Fatalf("%v is not a limit", p)
		}
	}
}

func TestX1PartialFillIsRefusedAtQuote(t *testing.T) {
	for _, p := range []*big.Int{atMin, atMax} {
		w, _, a, c := x1WorldFor(t)
		w.x1PriceAfter = p
		_, err := c.Quote(ctx, x1Req(a, SwapOptions{}))
		pe, ok := err.(*PreflightError)
		if !ok || !hasCode(pe, "X1_PARTIAL_FILL") {
			t.Fatalf("want X1_PARTIAL_FILL, got %v", err)
		}
	}
	w, _, a, c := x1WorldFor(t)
	w.x1PriceAfter, _ = new(big.Int).SetString("79228162514264337593543950336", 10)
	if _, err := c.Quote(ctx, x1Req(a, SwapOptions{})); err != nil {
		t.Fatalf("an ordinary price must pass: %v", err)
	}
}

func TestX1PartialFillDuringApproveIsStageRequote(t *testing.T) {
	w, k, a, c := x1WorldFor(t)
	q := mustQuote(t, c, x1Req(a, SwapOptions{}))
	w.onApprove = func() { w.x1PriceAfter = atMin }
	_, err := c.Send(ctx, w.signer(k, ChainBSC), q, SendOptions{})
	pe := asPreflight(t, err, StageRequote)
	if !hasCode(pe, "X1_PARTIAL_FILL") || len(w.approveCalls) != 1 || len(w.chains[ChainBSC].logs) != 0 {
		t.Fatalf("want exactly the approve and a requote-stage refusal: %v approves=%d", codesOf(pe), len(w.approveCalls))
	}
}

func TestX3PartialFillIsRefused(t *testing.T) {
	{
		w, _, a, c := r3World(t)
		w.x3PriceAfter = atMin
		_, err := c.Quote(ctx, QuoteRequest{Route: RouteSwapBridge, Amount: n18(50), Sender: a, Recipient: recipient, X3: &X3Request{TokenIn: tokenA, TokenOut: tok(w, ChainOne, "USDTx"), ToChain: ChainBSC}})
		pe, ok := err.(*PreflightError)
		if !ok || !hasCode(pe, "X3_PARTIAL_FILL") || len(w.approveCalls) != 0 || totalRaw(w) != 0 {
			t.Fatalf("want X3_PARTIAL_FILL with nothing sent, got %v", err)
		}
	}
	w, k, a, c := r3World(t)
	q := mustQuote(t, c, QuoteRequest{Route: RouteSwapBridge, Amount: n18(50), Sender: a, Recipient: recipient, X3: &X3Request{TokenIn: tokenA, TokenOut: tok(w, ChainOne, "USDTx"), ToChain: ChainBSC}})
	w.onApprove = func() { w.x3PriceAfter = atMax }
	_, err := c.Send(ctx, w.signer(k, ChainOne), q, SendOptions{})
	pe := asPreflight(t, err, StageRequote)
	if !hasCode(pe, "X3_PARTIAL_FILL") || len(w.approveCalls) != 1 || len(w.chains[ChainOne].logs) != 0 {
		t.Fatalf("want exactly the approve and a requote-stage refusal: %v approves=%d", codesOf(pe), len(w.approveCalls))
	}
}

func TestEncodeDestSwapExtraData(t *testing.T) {
	router := common.HexToAddress("0x0e36011c70e28df14b7eb39aab23f8e9f3fa39ba")
	base := X1Input{Router: router, TokenIn: common.HexToAddress("0x731a104a4461ae45bfef520468b43c262d35e682"), TokenOut: common.HexToAddress("0xff42c13d927a6b9265236619161accb227b6d452"),
		Fee: 100, Recipient: recipient, Deadline: 1_700_000_000, AmountIn: n18(5), AmountOutMinimum: n18(4)}
	plain, err := EncodeX1ExtraData(base)
	if err != nil {
		t.Fatal(err)
	}
	erc20, err := EncodeDestSwapExtraData(DestSwapInput{X1Input: base})
	if err != nil || !bytes.Equal(erc20, plain) {
		t.Fatalf("ERC20 in must equal the X1 encoding: %v", err)
	}
	native, err := EncodeDestSwapExtraData(DestSwapInput{X1Input: base, NativeIn: true})
	if err != nil {
		t.Fatal(err)
	}
	if common.BytesToAddress(native[:20]) != router || !bytes.Equal(native[20:24], MulticallSelector[:]) {
		t.Fatalf("want router || multicall, got %x", native[:24])
	}
	args, err := v3RouterABI.Methods["multicall"].Inputs.Unpack(native[24:])
	if err != nil {
		t.Fatal(err)
	}
	inner := args[0].([][]byte)
	if len(inner) != 2 || !bytes.Equal(inner[0], plain[20:]) || !bytes.Equal(inner[1], RefundETHSelector[:]) {
		t.Fatalf("want [exactInputSingle, refundETH], got %d calls", len(inner))
	}
}
