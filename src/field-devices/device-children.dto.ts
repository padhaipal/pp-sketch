import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { HomeNumberOutcome } from './device-commands';

export const MAX_IMPORT_ROWS = 300;

// One row of the uploaded sheet. Only shapes are checked here: a bad name,
// age or number is reported against its row, not by refusing the file.
export class ImportChildDto {
  @IsString()
  @MaxLength(200)
  name: string;

  @IsInt()
  @IsOptional()
  age?: number;

  @IsString()
  @MaxLength(50)
  @IsOptional()
  home_phone?: string;
}

export class ImportChildrenDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_IMPORT_ROWS)
  @ValidateNested({ each: true })
  @Type(() => ImportChildDto)
  children: ImportChildDto[];

  // Take children who are not in this file off the phone's list (their
  // records are kept) — for a phone moving to another school.
  @IsBoolean()
  @IsOptional()
  replace?: boolean;

  // Field devices only: the teacher whose class these children are in, so
  // their results count toward that school. A teacher's own phone needs none.
  @IsString()
  @MaxLength(50)
  @IsOptional()
  teacher_phone?: string;
}

export class LinkHomeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  home_phone: string;

  // Join the two records if the number has an account. Without it the number
  // is only noted and the answer is 'confirm'.
  @IsBoolean()
  @IsOptional()
  join?: boolean;
}

export interface ImportRowResult {
  name: string;
  status: 'added' | 'already_listed' | 'error';
  home: HomeNumberOutcome | null;
  error?: string;
}

export interface ImportChildrenResponse {
  results: ImportRowResult[];
  removed: number;
}

export interface DeviceChildRow {
  id: string;
  name: string;
  age: number | null;
  home_phone: string | null;
  // linked  — the child's record IS the home account
  // confirm — the home number has a separate account: link to join the two
  // waiting — that number has not messaged the bot yet
  home_status: 'linked' | 'confirm' | 'waiting' | 'none';
  // The name on the separate account, for the person confirming.
  home_account_name: string | null;
  // Latest lesson level; null until the first lesson after the ASER test.
  level: number | null;
  // 0 none … 4 story; null = no finished test.
  aser_level: number | null;
  school_messages: number;
  home_messages: number;
  last_used_at: string | Date | null;
  reading_now: boolean;
}

export interface DeviceChildrenResponse {
  // Whose class new children join; null = none set.
  teacher: { id: string; name: string | null } | null;
  children: DeviceChildRow[];
}
