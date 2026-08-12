export type PeerRole = "receiver" | "sender";

export interface DescriptionMessage {
  type: "description";
  description: {
    type: "offer" | "answer";
    sdp: string;
  };
}

export interface CandidateMessage {
  type: "candidate";
  candidate: RTCIceCandidateInit | null;
}

export type ClientSignalMessage = DescriptionMessage | CandidateMessage;

const MAX_SDP_LENGTH = 60_000;
const MAX_CANDIDATE_LENGTH = 4_096;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseClientSignal(raw: string): ClientSignalMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(value) || typeof value.type !== "string") {
    return undefined;
  }

  if (value.type === "description") {
    const description = value.description;
    if (
      !isRecord(description) ||
      (description.type !== "offer" && description.type !== "answer") ||
      typeof description.sdp !== "string" ||
      description.sdp.length === 0 ||
      description.sdp.length > MAX_SDP_LENGTH
    ) {
      return undefined;
    }

    return {
      type: "description",
      description: {
        type: description.type,
        sdp: description.sdp,
      },
    };
  }

  if (value.type === "candidate") {
    if (value.candidate === null) {
      return { type: "candidate", candidate: null };
    }
    if (!isRecord(value.candidate)) {
      return undefined;
    }
    const candidate = value.candidate.candidate;
    if (
      typeof candidate !== "string" ||
      candidate.length > MAX_CANDIDATE_LENGTH
    ) {
      return undefined;
    }

    return {
      type: "candidate",
      candidate: value.candidate as RTCIceCandidateInit,
    };
  }

  return undefined;
}
