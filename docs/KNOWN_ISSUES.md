# Known issues (noted, not fixed yet)

## 2026-12-18

### RAM-critical stop wipes the agent's work
Error banner: "RAM critical (219 MiB free < 256 MiB hard floor): request stopped; other programs took 3270 MiB since the engine was ready", with a Retry button.
When it fires, the agent's whole chat or thinking disappears.
Wanted: keep the partial thinking and output when the request is stopped.
Not located yet: a search for "RAM critical" and "hard floor" in `src` found nothing, so the message is probably built from parts.

### Chat auto-scroll fights the user
While the agent is thinking or responding, scrolling up gets pulled straight back down.
Wanted: stop following once the user scrolls up, and resume only when they return to the bottom.
