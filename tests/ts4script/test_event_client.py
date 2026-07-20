"""http_client event routing: post_event -> /v1/events."""
import ai_sim_mod.http_client as hc


def test_post_event_hits_v1_events(monkeypatch):
    captured = {}

    def _fake(method, path, body=None, timeout=None):
        captured.update(method=method, path=path, body=body)
        return {"ok": True}

    monkeypatch.setattr(hc, "_request", _fake)
    hc.post_event({"event_id": "e1", "type": "queue_idle"})
    assert captured["method"] == "POST"
    assert captured["path"] == "/v1/events"
    assert captured["body"]["type"] == "queue_idle"


