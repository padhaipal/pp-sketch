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

// A child on a shared phone's list. The child is a users row of its own; one
// child may be on several phones.
@Entity('device_children')
export class DeviceChildEntity {
  @PrimaryColumn({ type: 'uuid' })
  device_user_id: string;

  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'device_user_id' })
  device: UserEntity;

  @Index('idx_device_children_child')
  @PrimaryColumn({ type: 'uuid' })
  child_user_id: string;

  @ManyToOne(() => UserEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'child_user_id' })
  child: UserEntity;

  @Column({ type: 'text' })
  display_name: string;

  // The home number staff gave. Until that number messages the bot the child
  // has no account there; then it takes this child's record over.
  @Index('idx_device_children_home_phone', {
    where: '"home_phone" IS NOT NULL',
  })
  @Column({ type: 'text', nullable: true })
  home_phone: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_used_at: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
