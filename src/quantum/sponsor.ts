import { Database } from "../database.js";
import { Fault } from "../domain.js";

export interface QuantumSponsorship {
  reserve(planId: string, kind: "enroll" | "recover"): Promise<void>;
  complete(planId: string): Promise<void>;
}

export function assertQuantumSponsorshipLimits(
  perPlan: bigint,
  limits: Record<"enroll" | "recover", bigint>,
  feeReserve: bigint,
): void {
  if (perPlan <= 0n || feeReserve < 0n || limits.enroll < perPlan || limits.recover < perPlan)
    throw new Error("Invalid quantum sponsorship budget");
}

/** Durable budgets govern operator-paid storage, never user deposit amounts. */
export class QuantumSponsorBudget implements QuantumSponsorship {
  constructor(
    private readonly db: Database,
    private readonly perPlan: bigint,
    private readonly limits: Record<"enroll" | "recover", bigint>,
    private readonly available: () => Promise<bigint>,
    private readonly feeReserve: bigint,
    private readonly now: () => Date = () => new Date(),
  ) {
    assertQuantumSponsorshipLimits(perPlan, limits, feeReserve);
  }
  async reserve(planId: string, kind: "enroll" | "recover"): Promise<void> {
    const day = this.now().toISOString().slice(0, 10);
    await this.db.atomic(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,914))", ["quantum-sponsor"]);
      const prior = (await tx.query("SELECT kind FROM quantum_sponsor_plans WHERE plan_id=$1",[planId])).rows[0];
      if (prior) {
        if (prior.kind !== kind) throw new Error("Sponsorship plan kind changed");
        return;
      }
      const outstanding = BigInt((await tx.query("SELECT COALESCE(sum(reserved),0) amount FROM quantum_sponsor_plans WHERE completed_at IS NULL")).rows[0].amount);
      if (await this.available() < this.feeReserve + outstanding + this.perPlan)
        throw new Fault("sponsor_reserve", "Network fee sponsorship is temporarily unavailable. Your existing balance is unchanged.", 503);
      await tx.query("INSERT INTO quantum_sponsor_days(day,kind) VALUES($1,$2) ON CONFLICT DO NOTHING",[day,kind]);
      const total = BigInt((await tx.query("SELECT reserved FROM quantum_sponsor_days WHERE day=$1 AND kind=$2 FOR UPDATE",[day,kind])).rows[0].reserved);
      if (total + this.perPlan > this.limits[kind])
        throw new Fault("sponsor_budget", "Network fee sponsorship has reached its daily budget. Your existing balance is unchanged.", 503);
      await tx.query("UPDATE quantum_sponsor_days SET reserved=reserved+$3 WHERE day=$1 AND kind=$2",[day,kind,this.perPlan.toString()]);
      await tx.query("INSERT INTO quantum_sponsor_plans(plan_id,day,kind,reserved) VALUES($1,$2,$3,$4)",[planId,day,kind,this.perPlan.toString()]);
    });
  }
  async complete(planId: string): Promise<void> {
    await this.db.atomic(async (tx) => {
      await tx.query(
        "UPDATE quantum_sponsor_plans SET completed_at=COALESCE(completed_at,now()) WHERE plan_id=$1",
        [planId],
      );
    });
  }
}
