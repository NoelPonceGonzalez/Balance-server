/**
 * D090/D096 (cierre de la etapa 03): invariantes financieros del libro, sin cambiar el redondeo de los resultados.
 *  - una operación y su reversión recuperan el estado anterior (exacto, al céntimo y a la unidad mínima);
 *  - los traspasos internos no crean patrimonio;
 *  - repetir operaciones no acumula diferencias;
 *  - las cantidades pequeñas de cripto (1 satoshi) conservan su precisión.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyMovementToBooks, revertEffects, roundMoney, type AccountSnap, type Books, type HoldingSnap, type MovementDraft } from './finance.ts';

const account = (id: string, balance: number): AccountSnap => ({ id, name: id, kind: 'exchange', tracking: 'positions', currency: 'EUR', balance, eurPerUnit: null, updatedAt: null });
const holding = (id: string, accountId: string, quantity: number, costBasis: number | null): HoldingSnap => ({ id, accountId, name: id, assetClass: 'crypto', currency: 'EUR', quantity, unitMarketValue: 50000, costBasis, eurPerUnit: null, valuedAt: null });
const books = (a = 100, b = 0, q = 0.5, cost: number | null = 15000): Books => ({ accounts: [account('a', a), account('b', b)], holdings: [holding('h', 'a', q, cost), holding('k', 'b', 0.25, 5000)] });
const move = (draft: Partial<MovementDraft> & { type: MovementDraft['type']; amount: number }): MovementDraft => ({ accountId: 'a', applyToBalances: true, ...draft });

function apply(state: Books, draft: MovementDraft) {
  const applied = applyMovementToBooks(state, draft);
  if ('error' in applied) throw new Error(applied.error);
  return applied;
}
function roundTrip(state: Books, draft: MovementDraft): Books {
  const applied = apply(state, draft);
  const back = revertEffects(applied.books, applied.effects);
  if ('error' in back) throw new Error(back.error);
  return back;
}
const worth = (state: Books) => roundMoney(state.accounts.reduce((sum, row) => sum + row.balance, 0) + state.holdings.reduce((sum, row) => sum + row.quantity * (row.unitMarketValue ?? 0), 0));

/** Generador determinista (las pruebas no dependen del azar). */
function seeded(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1664525 + 1013904223) % 4294967296;
    return value / 4294967296;
  };
}

describe('invariantes financieros del libro', () => {
  it('deshacer recupera el estado exacto, también con importes de medio céntimo (contraejemplos de D096)', () => {
    const cases: [number, MovementDraft][] = [
      [-70.56, move({ type: 'fee', amount: 9.355 })],
      [-76.26, move({ type: 'deposit', amount: 9.555 })],
      [57.85, move({ type: 'income', amount: 10.355 })],
      [-30.43, move({ type: 'expense', amount: 85.805 })],
      [78.27, move({ type: 'fee', amount: 39.165 })],
    ];
    for (const [balance, draft] of cases) assert.deepEqual(roundTrip(books(balance), draft), books(balance), `${draft.type} ${draft.amount} sobre ${balance}`);
  });

  it('deshacer recupera el estado exacto en 8 000 operaciones de cada tipo (saldos, coste y cantidades)', () => {
    const random = seeded(20261202);
    const r = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
    const kinds = ['expense', 'income', 'buy', 'sell', 'cash-transfer', 'coin-transfer', 'adjustment'] as const;
    for (const kind of kinds) {
      for (let index = 0; index < 8000; index += 1) {
        const decimals = random() < 0.5 ? 2 : 3;
        const amount = r(random() * 5000 + 0.001, decimals) || 0.01;
        const q = r(random() * 2 + 1e-8, 8);
        const state = books(r(random() * 20000 - 10000, 2), r(random() * 5000, 2), q, r(random() * 30000, 2));
        const quantity = kind === 'buy' ? r(random() * 0.5 + 1e-8, 8) : r(random() * q, 8) || 1e-8;
        const draft =
          kind === 'buy' || kind === 'sell' ? move({ type: kind, amount, holdingId: 'h', quantity })
          : kind === 'cash-transfer' ? move({ type: 'transfer', amount, counterAccountId: 'b' })
          : kind === 'coin-transfer' ? move({ type: 'transfer', amount, counterAccountId: 'b', holdingId: 'h', counterHoldingId: 'k', quantity })
          : kind === 'adjustment' ? move({ type: 'adjustment', amount, holdingId: 'h', quantity, direction: random() < 0.5 ? 'in' : 'out' })
          : move({ type: kind, amount });
        const applied = applyMovementToBooks(state, draft);
        if ('error' in applied) continue;
        const back = revertEffects(applied.books, applied.effects);
        assert.ok(!('error' in back), `${kind}: no se pudo deshacer`);
        assert.deepEqual(back, state, `${kind} ${amount} (${index})`);
      }
    }
  });

  it('los traspasos internos no crean ni destruyen patrimonio, ni coste', () => {
    const state = books(1000.55, 20.1);
    const cash = apply(state, move({ type: 'transfer', amount: 333.335, counterAccountId: 'b' })).books;
    assert.equal(worth(cash), worth(state));
    const coin = apply(state, move({ type: 'transfer', amount: 1, counterAccountId: 'b', holdingId: 'h', counterHoldingId: 'k', quantity: 0.12345678 })).books;
    assert.equal(worth(coin), worth(state));
    const cost = (s: Books) => roundMoney(s.holdings.reduce((sum, row) => sum + (row.costBasis ?? 0), 0));
    assert.equal(cost(coin), cost(state), 'el coste viaja con la moneda');
    assert.equal(roundMoney(coin.holdings[0].quantity + coin.holdings[1].quantity), roundMoney(0.5 + 0.25, 8));
  });

  it('repetir no acumula diferencias: 1 000 veces aplicar y deshacer, y 100 cafés de 0,01 €', () => {
    let state = books(250.17);
    const draft = move({ type: 'expense', amount: 0.105 });
    for (let index = 0; index < 1000; index += 1) state = roundTrip(state, draft);
    assert.deepEqual(state, books(250.17));
    let coffee = books(0);
    for (let index = 0; index < 100; index += 1) coffee = apply(coffee, move({ type: 'expense', amount: 0.01 })).books;
    assert.equal(coffee.accounts[0].balance, -1, 'sin deriva de coma flotante (0,01 × 100 = 1,00 exacto)');
    let tenths = books(0);
    for (let index = 0; index < 1000; index += 1) tenths = apply(tenths, move({ type: 'income', amount: 0.1 })).books;
    assert.equal(tenths.accounts[0].balance, 100);
  });

  it('las cantidades pequeñas de cripto conservan su precisión (1 satoshi)', () => {
    let state = books(1000, 0, 0, null);
    for (let index = 0; index < 3; index += 1) state = apply(state, move({ type: 'buy', amount: 0.01, holdingId: 'h', quantity: 0.00000001 })).books;
    assert.equal(state.holdings[0].quantity, 0.00000003);
    state = apply(state, move({ type: 'sell', amount: 0.01, holdingId: 'h', quantity: 0.00000003 })).books;
    assert.equal(state.holdings[0].quantity, 0, 'vender todo no deja polvo');
    const passed = apply(books(0, 0, 0.00000001, 0.01), move({ type: 'transfer', amount: 0.01, counterAccountId: 'b', holdingId: 'h', counterHoldingId: 'k', quantity: 0.00000001 })).books;
    assert.equal(passed.holdings[0].quantity, 0);
    assert.equal(passed.holdings[1].quantity, 0.25000001);
    let dca = books(100000, 0, 0, null);
    for (let index = 0; index < 1000; index += 1) dca = apply(dca, move({ type: 'buy', amount: 0.5, holdingId: 'h', quantity: 0.00001234 })).books;
    assert.equal(dca.holdings[0].quantity, 0.01234);
    assert.equal(dca.holdings[0].costBasis, 500);
  });
});
