import type { ControlEvent, ControlEventType, Room } from "./types";

/**
 * Control events kept in the room and its file, enough for a long contest's
 * review of who had the keyboard. Room updates carry only the latest ones
 * (`ROOM_STATE_CONTROL_EVENTS` in roomBroadcast.ts).
 */
export const MAX_CONTROL_EVENTS = 1000;

function createEventId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function trimEventHistory<T>(items: T[], maxItems: number): T[] {
  if (items.length <= maxItems) {
    return items;
  }

  return items.slice(-maxItems);
}

export function appendControlEvent(
  room: Room,
  event: {
    type: ControlEventType;
    actor: string;
    targetUserName?: string;
    previousController?: string | null;
    nextController?: string | null;
    note?: string;
    /** When it happened, if not now. */
    createdAt?: string;
  }
): ControlEvent {
  const { createdAt, ...fields } = event;
  const savedEvent: ControlEvent = {
    id: createEventId("control"),
    createdAt: createdAt ?? new Date().toISOString(),
    ...fields,
  };

  room.controlTimeline.push(savedEvent);
  room.controlTimeline = trimEventHistory(
    room.controlTimeline,
    MAX_CONTROL_EVENTS
  );

  return savedEvent;
}

/**
 * Who holds control according to the timeline: the `nextController` of the
 * latest event that names one. Every kind of event that moves control sets
 * it, so kinds added later count without changes here.
 */
export function timelineController(timeline: readonly ControlEvent[]): string | null {
  for (let index = timeline.length - 1; index >= 0; index--) {
    const next = timeline[index].nextController;

    if (next !== undefined) return next;
  }

  return null;
}

/**
 * Make the timeline end with whoever holds control now. Control can change
 * without anyone acting: everyone leaves and the room closes, the server
 * stops, or an imported snapshot brings its own timeline. Without an event
 * the last holder would seem to keep the keyboard until the next change.
 */
export function recordControlHolder(room: Room, note: string, at?: Date): void {
  const holder = timelineController(room.controlTimeline);
  const next = room.currentController;

  if (holder === next) return;

  appendControlEvent(room, {
    type: next === null ? "auto_transferred" : "assigned",
    actor: "system",
    targetUserName: next ?? undefined,
    previousController: holder,
    nextController: next,
    note,
    createdAt: at?.toISOString(),
  });
}

function optionalName(value: unknown): string | null | undefined {
  return typeof value === "string" || value === null ? value : undefined;
}

/**
 * Control events read from a room file or an imported snapshot, keeping the
 * fields the server relies on and the latest `MAX_CONTROL_EVENTS`. Event
 * kinds this version does not know are kept.
 */
export function sanitizeControlTimeline(value: unknown): ControlEvent[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const events: ControlEvent[] = [];

  value.forEach((item: unknown, index) => {
    if (typeof item !== "object" || item === null) return;

    const event = item as Record<string, unknown>;

    if (
      typeof event.type !== "string" ||
      typeof event.createdAt !== "string" ||
      Number.isNaN(Date.parse(event.createdAt))
    ) {
      return;
    }

    const saved: ControlEvent = {
      id: typeof event.id === "string" ? event.id : `control_saved_${index}`,
      type: event.type as ControlEventType,
      createdAt: event.createdAt,
      actor: typeof event.actor === "string" ? event.actor : "system",
    };
    const target = optionalName(event.targetUserName);
    const previous = optionalName(event.previousController);
    const next = optionalName(event.nextController);

    if (typeof target === "string") saved.targetUserName = target;
    if (previous !== undefined) saved.previousController = previous;
    if (next !== undefined) saved.nextController = next;
    if (typeof event.note === "string") saved.note = event.note;

    events.push(saved);
  });

  return trimEventHistory(events, MAX_CONTROL_EVENTS);
}
