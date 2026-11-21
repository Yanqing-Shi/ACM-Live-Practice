import assert from "assert/strict";
import test from "node:test";
import { createDefaultRoom } from "./roomActions";
import {
  claimSeat,
  findMemberByToken,
  hashSessionToken,
  isCoach,
  releaseSeat,
  sanitizeMembers,
} from "./session";
import type { WebSocket } from "ws";

const fakeSocket = {} as WebSocket;

test("a new name gets a seat and a token that is stored only as a hash", () => {
  const room = createDefaultRoom();
  const claim = claimSeat(room, "Alice", undefined);

  assert.equal(claim.ok, true);
  if (!claim.ok) return;

  assert.equal(claim.isNewSeat, true);
  assert.equal(room.members.length, 1);
  assert.equal(room.members[0].tokenHash, hashSessionToken(claim.sessionToken));
  assert.equal(JSON.stringify(room.members).includes(claim.sessionToken), false);
});

test("a taken name needs the matching token", () => {
  const room = createDefaultRoom();
  const first = claimSeat(room, "Alice", undefined);
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const noToken = claimSeat(room, "Alice", undefined);
  assert.equal(noToken.ok, false);
  if (!noToken.ok) assert.equal(noToken.code, "name_taken");

  const wrongToken = claimSeat(room, "Alice", "not-the-token");
  assert.equal(wrongToken.ok, false);

  const resumed = claimSeat(room, "Alice", first.sessionToken);
  assert.equal(resumed.ok, true);
  if (resumed.ok) {
    assert.equal(resumed.isNewSeat, false);
    assert.equal(resumed.sessionToken, first.sessionToken);
  }
  assert.equal(room.members.length, 1);
});

test("one member's token cannot claim another member's name", () => {
  const room = createDefaultRoom();
  const alice = claimSeat(room, "Alice", undefined);
  const bob = claimSeat(room, "Bob", undefined);
  assert.equal(alice.ok && bob.ok, true);
  if (!alice.ok || !bob.ok) return;

  assert.equal(claimSeat(room, "Alice", bob.sessionToken).ok, false);
  assert.equal(findMemberByToken(room, bob.sessionToken)?.name, "Bob");
  assert.equal(findMemberByToken(room, "nope"), null);
  assert.equal(findMemberByToken(room, undefined), null);
});

test("a full room rejects new names until a seat is released", () => {
  const room = createDefaultRoom();

  assert.equal(claimSeat(room, "A", undefined, { maxMembers: 2 }).ok, true);
  assert.equal(claimSeat(room, "B", undefined, { maxMembers: 2 }).ok, true);

  const full = claimSeat(room, "C", undefined, { maxMembers: 2 });
  assert.equal(full.ok, false);
  if (!full.ok) assert.equal(full.code, "room_full");

  releaseSeat(room, "A");
  assert.equal(claimSeat(room, "C", undefined, { maxMembers: 2 }).ok, true);
});

test("a full room reuses a stale offline seat but never a connected one", () => {
  const room = createDefaultRoom();
  const start = new Date("2026-01-01T00:00:00.000Z");
  const later = new Date("2026-01-03T00:00:00.000Z");

  claimSeat(room, "Old", undefined, { now: start, maxMembers: 2 });
  claimSeat(room, "Online", undefined, { now: start, maxMembers: 2 });
  room.clients.push({ socket: fakeSocket, userName: "Online" });

  const claim = claimSeat(room, "New", undefined, { now: later, maxMembers: 2 });

  assert.equal(claim.ok, true);
  assert.deepEqual(
    room.members.map((member) => member.name).sort(),
    ["New", "Online"]
  );
});

test("a locked room refuses new names but admits members with their token", () => {
  const room = createDefaultRoom();
  const alice = claimSeat(room, "Alice", undefined);
  assert.equal(alice.ok, true);
  if (!alice.ok) return;

  room.locked = true;

  const stranger = claimSeat(room, "Mallory", undefined);
  assert.equal(stranger.ok, false);
  if (!stranger.ok) {
    assert.equal(stranger.code, "room_locked");
    assert.equal(stranger.error, "This room is locked. Ask a teammate inside to unlock it.");
  }

  // A seated name without its token is "taken", as when unlocked.
  const noToken = claimSeat(room, "Alice", undefined);
  assert.equal(noToken.ok, false);
  if (!noToken.ok) assert.equal(noToken.code, "name_taken");

  assert.equal(claimSeat(room, "Alice", alice.sessionToken).ok, true);
  assert.deepEqual(room.members.map((member) => member.name), ["Alice"]);
});

test("a locked full room does not hand out a stale seat either", () => {
  const room = createDefaultRoom();
  const start = new Date("2026-01-01T00:00:00.000Z");
  const later = new Date("2026-01-03T00:00:00.000Z");

  claimSeat(room, "Old", undefined, { now: start, maxMembers: 1 });
  room.locked = true;

  const claim = claimSeat(room, "New", undefined, { now: later, maxMembers: 1 });
  assert.equal(claim.ok, false);
  if (!claim.ok) assert.equal(claim.code, "room_locked");
  assert.deepEqual(room.members.map((member) => member.name), ["Old"]);
});

test("the lock clears when the last seat is released, not before", () => {
  const room = createDefaultRoom();

  claimSeat(room, "Alice", undefined);
  claimSeat(room, "Bob", undefined);
  room.locked = true;

  releaseSeat(room, "Alice");
  assert.equal(room.locked, true);

  releaseSeat(room, "Bob");
  assert.equal(room.locked, false);
  assert.equal(claimSeat(room, "Mallory", undefined).ok, true);
});

test("coaches have their own seats: a full team still lets its coach in", () => {
  const room = createDefaultRoom();
  const limits = { maxMembers: 2, maxCoaches: 1 };

  assert.equal(claimSeat(room, "Alice", undefined, limits).ok, true);
  assert.equal(claimSeat(room, "Bob", undefined, limits).ok, true);

  const carol = claimSeat(room, "Carol", undefined, limits);
  assert.equal(carol.ok, false);
  if (!carol.ok) assert.equal(carol.code, "room_full");

  const coach = claimSeat(room, "Coach", undefined, { ...limits, role: "coach" });
  assert.equal(coach.ok, true);
  if (coach.ok) assert.equal(coach.member.role, "coach");

  const second = claimSeat(room, "Coach Two", undefined, { ...limits, role: "coach" });
  assert.equal(second.ok, false);
  if (!second.ok) {
    assert.equal(second.code, "room_full");
    assert.match(second.error, /no free coach seat/);
  }

  // A team seat freed is for the team; the coach seat did not count.
  releaseSeat(room, "Bob");
  assert.equal(claimSeat(room, "Dave", undefined, limits).ok, true);
  assert.deepEqual(
    room.members.map((member) => [member.name, member.role ?? "team"]),
    [["Alice", "team"], ["Coach", "coach"], ["Dave", "team"]]
  );
});

test("a seat keeps its role: a returning member gets their own, whatever they ask", () => {
  const room = createDefaultRoom();
  const coach = claimSeat(room, "Carol", undefined, { role: "coach" });
  const alice = claimSeat(room, "Alice", undefined);
  assert.ok(coach.ok && alice.ok);
  if (!coach.ok || !alice.ok) return;

  const coachBack = claimSeat(room, "Carol", coach.sessionToken);
  const aliceBack = claimSeat(room, "Alice", alice.sessionToken, { role: "coach" });

  assert.ok(coachBack.ok && aliceBack.ok);
  if (!coachBack.ok || !aliceBack.ok) return;
  assert.equal(coachBack.isNewSeat, false);
  assert.equal(coachBack.member.role, "coach");
  assert.equal(aliceBack.member.role, undefined);
  assert.equal(isCoach(room, "Carol"), true);
  assert.equal(isCoach(room, "Alice"), false);
  assert.equal(isCoach(room, "Nobody"), false);
});

test("a stale seat is reused only by someone of the same kind", () => {
  const room = createDefaultRoom();
  const start = new Date("2026-01-01T00:00:00.000Z");
  const later = new Date("2026-01-03T00:00:00.000Z");
  const limits = { maxMembers: 1, maxCoaches: 1 };

  claimSeat(room, "Old Player", undefined, { ...limits, now: start });
  claimSeat(room, "Old Coach", undefined, { ...limits, now: start, role: "coach" });

  const coach = claimSeat(room, "New Coach", undefined, { ...limits, now: later, role: "coach" });
  assert.equal(coach.ok, true);
  assert.deepEqual(room.members.map((member) => member.name), ["Old Player", "New Coach"]);

  const player = claimSeat(room, "New Player", undefined, { ...limits, now: later });
  assert.equal(player.ok, true);
  assert.deepEqual(room.members.map((member) => member.name), ["New Coach", "New Player"]);
});

test("the lock clears when the last team seat goes, though a coach still has one", () => {
  const room = createDefaultRoom();

  claimSeat(room, "Alice", undefined);
  claimSeat(room, "Coach", undefined, { role: "coach" });
  room.locked = true;

  // A coach cannot unlock the room, so it would stay locked for good.
  releaseSeat(room, "Alice");
  assert.equal(room.locked, false);
});

test("members loaded from disk keep a coach's role and drop roles they do not know", () => {
  const members = sanitizeMembers([
    { name: "Coach", tokenHash: "h1", joinedAt: "t", lastSeenAt: "t", role: "coach" },
    { name: "Judge", tokenHash: "h2", joinedAt: "t", lastSeenAt: "t", role: "judge" },
  ]);

  assert.equal(members[0].role, "coach");
  assert.equal("role" in members[1], false);
});

test("members loaded from disk drop malformed and duplicate entries", () => {
  const members = sanitizeMembers([
    { name: "Alice", tokenHash: "h1", joinedAt: "t", lastSeenAt: "t" },
    { name: "Alice", tokenHash: "h2" },
    { name: 5, tokenHash: "h3" },
    { name: "Bob" },
    null,
  ]);

  assert.equal(members.length, 1);
  assert.equal(members[0].tokenHash, "h1");
  assert.deepEqual(sanitizeMembers("nope"), []);
});
