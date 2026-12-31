import { DataSource } from 'typeorm';
import { UserEntity } from '../../users/user.entity';
import { LetterEntity } from '../../literacy/letters/letter.entity';
import { MediaMetaDataEntity } from '../../media-meta-data/media-meta-data.entity';
import { ScoreEntity } from '../../literacy/score/score.entity';
import { LiteracyLessonStateEntity } from '../../literacy/literacy-lesson/literacy-lesson-state.entity';
import { QuizResponseEntity } from '../dashboard/quiz-response.entity';
import { MailingListEntryEntity } from '../dashboard/mailing-list-entry.entity';
import { QuizShareTokenEntity } from '../dashboard/quiz-share-token.entity';
import { OnboardingStateEntity } from '../../onboarding/onboarding-state.entity';
import { OutboundMessageEntity } from '../../outbound-messages/outbound-message.entity';
import { GeoEntityEntity } from '../../geo-entities/geo-entity.entity';
import {
  TestResultStudentEntity,
  TestResultGeoEntityEntity,
  TestRunEntity,
} from '../../literacy/score/test-results.entity';
import { DeviceChildEntity } from '../../field-devices/device-child.entity';
import { DeviceSessionEntity } from '../../field-devices/device-session.entity';
// TEMPORARY(field-worker): remove with the worker dashboard
import { FieldWorkerRecordEntity } from '../../field-worker/field-worker-record.entity';

export const AppDataSource = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  entities: [
    UserEntity,
    LetterEntity,
    MediaMetaDataEntity,
    ScoreEntity,
    LiteracyLessonStateEntity,
    QuizResponseEntity,
    MailingListEntryEntity,
    QuizShareTokenEntity,
    OnboardingStateEntity,
    OutboundMessageEntity,
    GeoEntityEntity,
    TestResultStudentEntity,
    TestResultGeoEntityEntity,
    TestRunEntity,
    DeviceChildEntity,
    DeviceSessionEntity,
    // TEMPORARY(field-worker): remove with the worker dashboard
    FieldWorkerRecordEntity,
  ],
  migrations: ['dist/interfaces/database/migrations/*.js'],
  synchronize: false,
  logging: process.env.TYPEORM_LOGGING === 'true',
  // node-postgres pool size PER REPLICA. With N pp-sketch replicas the total
  // demand is N*max against Postgres max_connections (currently 350): keep
  // (replicas * max) well under it, leaving headroom for the dashboard,
  // migrations, admin, and deploy-time overlap.
  extra: { max: 20 },
});
