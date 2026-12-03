import mongoose from 'mongoose';
import type { LeaseStore } from './jobs.js';

/** MACROFASE 06 (G): lease por proceso en MongoDB (JOBS_COORDINATION=on). Sin datos de usuarios. */
const JobLeaseSchema = new mongoose.Schema(
  {
    _id: { type: String },
    holder: { type: String, required: true },
    until: { type: Date, required: true },
    acquiredAt: { type: Date, required: true },
  },
  { versionKey: false },
);

export const JobLease = mongoose.model('PatJobLease', JobLeaseSchema, 'pat_job_leases');

export class MongoLeaseStore implements LeaseStore {
  async acquire(job: string, holder: string, ttlMs: number, now: number): Promise<boolean> {
    try {
      // Se toma si no existe, si ha caducado o si ya es de esta instancia; si otra lo tiene vigente, el upsert
      // choca con el _id existente (E11000) y se responde que no.
      const row = await JobLease.findOneAndUpdate(
        { _id: job, $or: [{ until: { $lt: new Date(now) } }, { holder }] },
        { $set: { holder, until: new Date(now + ttlMs), acquiredAt: new Date(now) } },
        { upsert: true, new: true, lean: true },
      );
      return row?.holder === holder;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return false;
      throw error;
    }
  }

  async release(job: string, holder: string): Promise<void> {
    await JobLease.updateOne({ _id: job, holder }, { $set: { until: new Date(0) } });
  }
}
