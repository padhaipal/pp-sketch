import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AppDataSource } from './interfaces/database/data-source';
import { UserModule } from './users/user.module';
import { MediaMetaDataModule } from './media-meta-data/media-meta-data.module';
import { LiteracyLessonModule } from './literacy/literacy-lesson/literacy-lesson.module';
import { LetterModule } from './literacy/letters/letter.module';
import { ScoreModule } from './literacy/score/score.module';
import { DashboardModule } from './interfaces/dashboard/dashboard.module';
import { ReportCardModule } from './notifier/report-card/report-card.module';
import { MorningUpdateModule } from './notifier/morning-update.module';
import { HealthController } from './health/health.controller';
import { WabotInboundController } from './interfaces/wabot/inbound/inbound.controller';
import { HeygenInboundController } from './interfaces/heygen/inbound/inbound.controller';
import { CacheService } from './interfaces/redis/cache';
import { MirrorModule } from './mirror/mirror.module';
import { OutboundMessageModule } from './outbound-messages/outbound-message.module';
import { OnboardingModule } from './onboarding/onboarding.module';
import { GeoEntityModule } from './geo-entities/geo-entity.module';
import { TestResultsModule } from './literacy/score/test-results.module';
import { DeviceChildrenModule } from './field-devices/device-children.module';
// TEMPORARY(field-worker): remove with the worker dashboard
import { FieldWorkerModule } from './field-worker/field-worker.module';
import { ApiKeyGuard } from './auth/api-key.guard';

@Module({
  imports: [
    TypeOrmModule.forRoot(AppDataSource.options),
    UserModule,
    MediaMetaDataModule,
    LiteracyLessonModule,
    LetterModule,
    ScoreModule,
    DashboardModule,
    ReportCardModule,
    MorningUpdateModule,
    MirrorModule.register(),
    OutboundMessageModule,
    OnboardingModule,
    GeoEntityModule,
    TestResultsModule,
    DeviceChildrenModule,
    // TEMPORARY(field-worker): remove with the worker dashboard
    FieldWorkerModule,
  ],
  controllers: [
    AppController,
    HealthController,
    WabotInboundController,
    HeygenInboundController,
  ],
  providers: [
    AppService,
    CacheService,
    // Every route needs an x-api-key badge unless @Public() (auth/api-keys.ts).
    { provide: APP_GUARD, useClass: ApiKeyGuard },
  ],
})
export class AppModule {}
