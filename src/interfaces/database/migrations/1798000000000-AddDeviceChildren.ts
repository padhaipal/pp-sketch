import { MigrationInterface, QueryRunner } from 'typeorm';

// Several children on one phone (docs/field-devices.md).
//   device_children — who is on a phone's list
//   device_sessions — who is using the phone now (NULL child = a guest)
//   media_metadata.via_device_user_id — the shared phone a message was sent
//     from; NULL = the user's own phone. Drives the 24 h voice deletion and
//     keeps the home-phone nudges off school use. Existing rows stay NULL, so
//     nothing recorded before this migration is ever deleted by it.
export class AddDeviceChildren1798000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "device_children" (
        "device_user_id" uuid NOT NULL,
        "child_user_id" uuid NOT NULL,
        "display_name" text NOT NULL,
        "home_phone" text,
        "last_used_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_device_children" PRIMARY KEY ("device_user_id", "child_user_id"),
        CONSTRAINT "FK_device_children_device" FOREIGN KEY ("device_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_device_children_child" FOREIGN KEY ("child_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_device_children_child" ON "device_children" ("child_user_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_device_children_home_phone" ON "device_children" ("home_phone") WHERE "home_phone" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE TABLE "device_sessions" (
        "device_user_id" uuid NOT NULL,
        "child_user_id" uuid,
        "last_message_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_device_sessions" PRIMARY KEY ("device_user_id"),
        CONSTRAINT "FK_device_sessions_device" FOREIGN KEY ("device_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
        CONSTRAINT "FK_device_sessions_child" FOREIGN KEY ("child_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION
      )`,
    );
    // No foreign key: it is a marker, and must outlive the device's row (a
    // cleared marker would exempt a recording from the 24 h deletion).
    await queryRunner.query(
      `ALTER TABLE "media_metadata" ADD "via_device_user_id" uuid`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_media_metadata_device_audio" ON "media_metadata" ("created_at") WHERE "via_device_user_id" IS NOT NULL AND "s3_key" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "idx_media_metadata_device_audio"`);
    await queryRunner.query(
      `ALTER TABLE "media_metadata" DROP COLUMN "via_device_user_id"`,
    );
    await queryRunner.query(`DROP TABLE "device_sessions"`);
    await queryRunner.query(`DROP TABLE "device_children"`);
  }
}
