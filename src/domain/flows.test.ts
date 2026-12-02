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
  assert.equal(classifyMovement({ type: 'expense', category: 'Principal préstamo', ...bank }), 'financing');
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
