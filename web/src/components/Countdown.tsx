import { useEffect, useState } from "react";
import { formatCountdown } from "../lib/countdown";

/** The time left until `deadlineMs` (server time), as "0:42", kept current while shown. */
export function Countdown({
  deadlineMs,
  serverTimeOffsetMs,
}: {
  deadlineMs: number;
  serverTimeOffsetMs: number;
}) {
  const [now, setNow] = useState(() => Date.now() + serverTimeOffsetMs);

  useEffect(() => {
    setNow(Date.now() + serverTimeOffsetMs);

    const timer = window.setInterval(() => setNow(Date.now() + serverTimeOffsetMs), 500);

    return () => window.clearInterval(timer);
  }, [serverTimeOffsetMs]);

  // A timer is not read out on every tick, unlike the rest of its banner.
  return (
    <span className="countdown" role="timer">
      {formatCountdown(deadlineMs - now)}
    </span>
  );
}
