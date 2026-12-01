/** B012 (3.J): el esquema de extras guarda lo que la ruta ya validaba (antes Mongoose lo descartaba en silencio). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { Extra } from './Extra.ts';

test('foto, fecha de compra y opciones de un extra se conservan al guardar', () => {
  const doc = new Extra({
    userId: new mongoose.Types.ObjectId(),
    place: 'objeto',
    name: 'Reloj',
    valueEur: 150,
    costEur: 120,
    imageUrl: 'https://example.com/reloj.jpg',
    boughtOn: '2026-11-30',
    track: true,
    counts: false,
  }).toObject();
  assert.equal(doc.imageUrl, 'https://example.com/reloj.jpg');
  assert.equal(doc.boughtOn, '2026-11-30');
  assert.equal(doc.track, true);
  assert.equal(doc.counts, false);
  assert.equal(doc.valueEur, 150, 'el valor no cambia');
});

test('sin opciones: los mismos valores que la ruta y el panel suponían (sigue, cuenta en el total)', () => {
  const doc = new Extra({ userId: new mongoose.Types.ObjectId(), place: 'objeto', name: 'Lámpara', valueEur: 40 }).toObject();
  assert.equal(doc.track, false);
  assert.equal(doc.counts, true);
  assert.equal(doc.imageUrl, '');
});
