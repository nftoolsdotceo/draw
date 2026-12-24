/** The shapes of a giveaway's public proof JSON (no Discord id, no staff note). */
import type { ProofPoints } from "./points.ts";

export type { ProofPoints };

export type GiveawayStatus =
  | "draft"
  | "publishing"
  | "open"
  | "closing"
  | "frozen"
  | "drawing"
  | "drawn"
  | "completed"
  | "cancelled"
  | "failed";

/** `points_snapshot` (spec `nftools-giveaway-v2-points`): weights from a closed points season. */
export type WeightMode = "one_each" | "role_bonus" | "nft_count" | "points_snapshot";

export type PickStatus =
  "announcing" | "awaiting_claim" | "claimed" | "delivered" | "expired" | "replaced" | "won";

/** Why staff replaced a winner. Codes only, no free text; the reason never enters the seed. */
export type ReplaceReason =
  "left_server" | "lost_role" | "declined" | "address_unusable" | "staff_decision";

export interface ProofEntrant {
  entrant_hash: string;
  weight: number;
}

export interface ProofPick {
  pick_index: number;
  entrant_hash: string;
  kind: "winner" | "reroll";
  status: PickStatus;
  rerolled_at: string | null;
  rerolled_by_request_id: number | null;
  drawn_by_request_id: number | null;
}

export interface ProofRerollRequest {
  id: number;
  requested_at: string;
  pick_index: number | null;
  pick_count: number;
  replaced_pick_indexes: number[];
  new_pick_indexes: number[];
  status: "pending" | "done" | "empty";
  first_new_pick_index: number | null;
  /** Present only when staff gave a reason, so proofs without one stay byte-identical. */
  reason?: ReplaceReason;
}

export interface ProofData {
  /** The draw specification the proof follows (`DRAW_SPEC`); it selects the seed domain. */
  spec: string;
  public_id: string;
  status: GiveawayStatus;
  failed_from_status: GiveawayStatus | null;
  title: string;
  prize: string;
  ends_at: string;
  entry_count: number;
  winners_count: number;
  weight_mode: WeightMode;
  published_at: string | null;
  cancelled_at: string | null;
  secret_commitment: string | null;
  // from frozen_at
  frozen_at?: string;
  manifest_hash?: string;
  manifest_count?: number;
  manifest_total_weight?: number;
  freeze_slot?: number;
  target_slot?: number;
  entrants?: ProofEntrant[];
  // from block_slot
  block_slot?: number;
  block_hash?: string;
  block_time?: number;
  // from secret_revealed
  secret_revealed?: string;
  salt_revealed?: string;
  picks?: ProofPick[];
  reroll_requests?: ProofRerollRequest[];
  /**
   * Spec `nftools-giveaway-v2-points` only: the closed season whose snapshot gave the weights and
   * the rule. Entrants still carry their weight only, never a balance or a `member_hash`.
   */
  points?: ProofPoints;
}
