from datetime import datetime, timezone

from dekt_gui.calendar_utils import CalendarEvent
from dekt_gui.ics_exporter import export_events_to_ics


def sample():
    return CalendarEvent(id=8, title="Example", start_time=datetime(2026, 12, 14, 8),
                         contact_name="FakeContact", contact_phone="DummyNumber")


def uid(event):
    return next(row for row in export_events_to_ics([event]).splitlines() if row.startswith("UID:"))


def test_event_identity_is_independent_of_title_and_location():
    event = sample()
    original = uid(event)
    event.location = "updated"
    event.title = "changed"
    assert uid(event) == original
    event.id = 9
    assert uid(event) != original


def test_shared_calendar_defaults_to_no_contacts():
    shared = export_events_to_ics([sample()])
    assert "FakeContact" not in shared and "DummyNumber" not in shared
    assert "DummyNumber" in export_events_to_ics([sample()], include_contacts=True)


def test_aware_timestamp_does_not_get_converted_twice():
    event = sample()
    event.start_time = datetime(2026, 12, 14, 0, tzinfo=timezone.utc)
    assert "DTSTART:20261214T000000Z" in export_events_to_ics([event])
