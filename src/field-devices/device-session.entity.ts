import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { UserEntity } from '../users/user.entity';

// Who is using a shared phone now. No row = the phone never used the child
// commands; child_user_id NULL = a guest (`new child` / `levelN`).
@Entity('device_sessions')
export class DeviceSessionEntity {
  @PrimaryColumn({ type: 'uuid' })
  device_user_id: string;

  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'device_user_id' })
  device: UserEntity;

  @Column({ type: 'uuid', nullable: true })
  child_user_id: string | null;

  @ManyToOne(() => UserEntity, { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'child_user_id' })
  child: UserEntity | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  last_message_at: Date;
}
