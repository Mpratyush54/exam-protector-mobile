r"""Development only: join the self-test room as a hidden subscriber and count
decoded video frames per published track name (phone-back, phone-front).

    python subscribe.py ws://127.0.0.1:27880 <subscribe-token> [seconds]

Prints one JSON line per second with frame counts, then a summary. Needs the
`livekit` Python package (rtc SDK), e.g. D:\Phone-Proctor\.venv (livekit==1.2.1).
"""
import asyncio
import json
import sys
import time

from livekit import rtc


async def main(url: str, token: str, seconds: float) -> None:
    room = rtc.Room()
    frames: dict[str, int] = {}
    sizes: dict[str, str] = {}
    muted: dict[str, bool] = {}
    tasks = []

    async def consume(track: rtc.Track, name: str) -> None:
        stream = rtc.VideoStream(track)
        async for event in stream:
            frames[name] = frames.get(name, 0) + 1
            sizes[name] = f"{event.frame.width}x{event.frame.height}"

    @room.on("track_subscribed")
    def on_track(track: rtc.Track, publication: rtc.RemoteTrackPublication, participant: rtc.RemoteParticipant) -> None:
        if track.kind == rtc.TrackKind.KIND_VIDEO:
            print(json.dumps({"subscribed": publication.name, "participant": participant.identity,
                              "source": str(publication.source), "simulcasted": publication.simulcasted}), flush=True)
            tasks.append(asyncio.ensure_future(consume(track, publication.name)))

    @room.on("track_muted")
    def on_muted(participant, publication) -> None:
        muted[publication.name] = True
        print(json.dumps({"t": round(time.time() - start, 1), "muted": publication.name}), flush=True)

    @room.on("track_unmuted")
    def on_unmuted(participant, publication) -> None:
        muted[publication.name] = False
        print(json.dumps({"t": round(time.time() - start, 1), "unmuted": publication.name}), flush=True)

    start = time.time()
    await room.connect(url, token, rtc.RoomOptions(auto_subscribe=True))
    print(json.dumps({"connected": room.name, "remote": [p.identity for p in room.remote_participants.values()]}), flush=True)
    last = {}
    while time.time() - start < seconds:
        await asyncio.sleep(1)
        delta = {k: v - last.get(k, 0) for k, v in frames.items()}
        last = dict(frames)
        print(json.dumps({"t": round(time.time() - start), "fps": delta, "total": frames, "size": sizes}), flush=True)
    print(json.dumps({"summary": {"frames": frames, "size": sizes, "seconds": seconds}}), flush=True)
    for task in tasks:
        task.cancel()
    await room.disconnect()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2], float(sys.argv[3]) if len(sys.argv) > 3 else 60))
