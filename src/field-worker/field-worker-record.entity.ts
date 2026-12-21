// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { UserEntity } from '../users/user.entity';
import type { FieldWorkerRecordKind } from './field-worker.dto';

// What a field worker did, copied up from their browser. One row per event;
// `kind` says what `payload` holds (field-worker.dto.ts).
@Index('idx_field_worker_records_worker_occurred', [
  'worker_user_id',
  'occurred_at',
])
@Entity('field_worker_records', {
  comment:
    'TEMPORARY: drop when the worker dashboard (/field-worker) is removed',
})
export class FieldWorkerRecordEntity {
  @PrimaryColumn({ type: 'uuid' })
  worker_user_id: string;

  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'worker_user_id' })
  worker: UserEntity;

  @PrimaryColumn({ type: 'text' })
  kind: FieldWorkerRecordKind;

  @PrimaryColumn({ type: 'text' })
  record_id: string;

  @Column({ type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ type: 'timestamptz' })
  occurred_at: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
