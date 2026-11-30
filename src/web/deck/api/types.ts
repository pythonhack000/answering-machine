// The deck defines no wire or core types of its own (DD6). Everything here is
// a re-export, so a shape can only drift in one place.

export type {
  TrackSummary,
  TrackDetail,
  Settings,
  CallerRecord,
  LiveInfo,
  ErrorCode,
} from '../../../shared/api';

export type { Brief, PhoneStatus, SpeakSpec, Lang, CallerRule } from '../../../core';
