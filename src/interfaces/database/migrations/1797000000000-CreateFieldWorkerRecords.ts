import { MigrationInterface, QueryRunner } from 'typeorm';

// TEMPORARY(field-worker): the one table of the temporary worker dashboard
// (src/field-worker, pp-dashboard /field-worker). When that feature is
// removed, KEEP this file (it has already run) and drop the table with a new
// migration. Nothing else reads or writes it.
export class CreateFieldWorkerRecords1797000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "field_worker_records" (
        "worker_user_id" uuid NOT NULL,
        "kind" text NOT NULL,
        "record_id" text NOT NULL,
        "payload" jsonb NOT NULL,
        "occurred_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_field_worker_records" PRIMARY KEY ("worker_user_id", "kind", "record_id"),
        CONSTRAINT "FK_field_worker_records_worker" FOREIGN KEY ("worker_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_field_worker_records_worker_occurred" ON "field_worker_records" ("worker_user_id", "occurred_at")`,
    );
    await queryRunner.query(
      `COMMENT ON TABLE "field_worker_records" IS 'TEMPORARY: drop when the worker dashboard (/field-worker) is removed'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "field_worker_records"`);
  }
}
