import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMovement, isOrdinary } from './flows.ts';

const bank = { investAccount: false };
const broker = { investAccount: true };

test('compra de acciones: inversión, no gasto', () => {
  assert.equal(classifyMovement({ type: 'buy', ...broker }), 'investment');
  assert.equal(isOrdinary(classifyMovement({ type: 'buy', ...broker })), false);
});

test('traspaso entre cuentas propias: interno; de banco a bróker: aportación a inversión', () => {
  assert.equal(classifyMovement({ type: 'transfer', ...bank, counterInvest: false }), 'internal');
  assert.equal(classifyMovement({ type: 'transfer', ...broker, counterInvest: true }), 'internal');
  assert.equal(classifyMovement({ type: 'transfer', ...bank, counterInvest: true }), 'investment');
  assert.equal(classifyMovement({ type: 'transfer', ...broker, counterInvest: false }), 'investment');
});

test('corrección de saldo: ajuste, nunca ingreso, gasto ni rendimiento', () => {
  assert.equal(classifyMovement({ type: 'adjustment', ...bank }), 'adjustment');
  assert.equal(isOrdinary('adjustment'), false);
});

test('dividendo: rendimiento de inversión, no salario', () => {
  assert.equal(classifyMovement({ type: 'reward', category: 'Dividendo', ...broker }), 'investment_income');
  assert.equal(isOrdinary('investment_income'), false);
});

test('amortización de principal: financiación; intereses del préstamo: gasto', () => {
  assert.equal(classifyMovement({ type: 'expense', category: 'Amortización hipoteca', ...bank }), 'financing');
  // MACROFASE 03 (2.1): «Principal» como nombre de categoría ya no convierte nada por sí solo; hace falta el significado explícito.
  assert.equal(classifyMovement({ type: 'expense', category: 'Principal préstamo', ...bank }), 'expense');
  assert.equal(classifyMovement({ type: 'expense', category: 'Banco', flowKind: 'debt_principal', ...bank }), 'financing');
  assert.equal(classifyMovement({ type: 'expense', category: 'Intereses préstamo', ...bank }), 'expense');
  assert.equal(classifyMovement({ type: 'income', category: 'Préstamo recibido', ...bank }), 'financing');
});

test('devolución resta del gasto; comisión de banco es gasto; de bróker, inversión', () => {
  assert.equal(classifyMovement({ type: 'income', category: 'Devolución Zara', ...bank }), 'refund');
  assert.equal(classifyMovement({ type: 'income', category: 'Nómina', ...bank }), 'income');
  assert.equal(classifyMovement({ type: 'fee', ...bank }), 'expense');
  assert.equal(classifyMovement({ type: 'fee', ...broker }), 'investment');
  assert.equal(classifyMovement({ type: 'deposit', ...broker }), 'investment');
});

test('significado explícito: manda sobre la categoría y debe ser compatible con el tipo', async () => {
  const { classify, flowKindAllowed } = await import('./flows.ts');
  assert.deepEqual(classify({ type: 'expense', category: 'Amortización', ...bank }), { kind: 'debt_principal', cls: 'financing', source: 'category', review: true });
  assert.deepEqual(classify({ type: 'expense', category: 'Amortización', flowKind: 'expense', ...bank }), { kind: 'expense', cls: 'expense', source: 'explicit', review: false });
  assert.deepEqual(classify({ type: 'income', category: 'Ropa', flowKind: 'refund', ...bank }), { kind: 'refund', cls: 'refund', source: 'explicit', review: false });
  assert.equal(classify({ type: 'expense', category: 'Hipoteca', flowKind: 'debt_interest', ...bank }).cls, 'expense');
  // Incompatible (un gasto no puede ser un dividendo): se ignora y se deduce del tipo.
  assert.equal(flowKindAllowed('expense', 'dividend'), false);
  assert.deepEqual(classify({ type: 'expense', category: 'Ocio', flowKind: 'dividend', ...bank }), { kind: 'expense', cls: 'expense', source: 'type', review: false });
  assert.equal(classify({ type: 'reward', category: 'Intereses', ...broker }).kind, 'interest');
  assert.equal(classify({ type: 'transfer', ...bank, counterInvest: true }).kind, 'contribution');
  assert.equal(classify({ type: 'adjustment', ...bank }).kind, 'balance_adjustment');
});
