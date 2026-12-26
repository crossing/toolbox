// The calendar tools only rename arguments, so the risk is a name Google does
// not know: its server would ignore or refuse it. GOOGLE_TOOLS is the argument
// list Google's server published on 2026-12-25 (tools/list needs no login).

import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCalendarReadTools, registerCalendarWriteTools } from "../src/calendar";
import { GoogleMcpError } from "../src/googlemcp";
import { defaultServiceToggles } from "../src/registry";

const GOOGLE_TOOLS: Record<string, { required: string[]; properties: string[] }> = {
  list_calendars: {
    required: [],
    properties: ["pageSize", "pageToken"],
  },
  list_events: {
    required: [],
    properties: ["calendarId", "endTime", "eventType", "eventTypeFilter", "fullText", "orderBy", "pageSize", "pageToken", "startTime", "timeZone"],
  },
  search_events: {
    required: ["query"],
    properties: ["pageSize", "pageToken", "query"],
  },
  get_event: {
    required: ["eventId"],
    properties: ["calendarId", "eventId"],
  },
  create_event: {
    required: ["summary", "startTime", "endTime"],
    properties: ["addGoogleMeetUrl", "allDay", "attachments", "attendeeEmails", "attendees", "availability", "calendarId", "colorId", "description", "endTime", "eventType", "googleMeetUrl", "guestPermissions", "location", "notificationLevel", "overrideReminders", "recurrenceData", "startTime", "summary", "timeZone", "useDefaultReminders", "visibility", "workingLocationProperties"],
  },
  update_event: {
    required: ["eventId"],
    properties: ["addGoogleMeetUrl", "addedAttachments", "addedAttendeeEmails", "addedAttendees", "allDay", "availability", "calendarId", "colorId", "description", "endTime", "eventId", "googleMeetUrl", "guestPermissions", "location", "notificationLevel", "overrideReminders", "removedAttachmentFileUrls", "removedAttendeeEmails", "startTime", "summary", "timeZone", "useDefaultReminders", "visibility"],
  },
  respond_to_event: {
    required: ["eventId", "responseStatus"],
    properties: ["calendarId", "eventId", "notificationLevel", "responseComment", "responseStatus"],
  },
  delete_event: {
    required: ["eventId"],
    properties: ["calendarId", "eventId", "notificationLevel"],
  },
};

type Result = { content: { text: string }[]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;
interface Config {
  description: string;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema: { parse(args: unknown): Record<string, unknown> };
}

function harness(reply: () => unknown = () => ({ ok: true })) {
  const calls: { server: string; name: string; args: Record<string, unknown>; account?: string }[] = [];
  const tools = new Map<string, { config: Config; handler: Handler }>();
  const server = { registerTool: (name: string, config: Config, handler: Handler) => tools.set(name, { config, handler }) };
  const getClient = async (account?: string) => ({
    async callTool(server: string, name: string, args: Record<string, unknown>) {
      calls.push({ server, name, args, account });
      return reply();
    },
  });
  registerCalendarReadTools(server as never, getClient as never);
  registerCalendarWriteTools(server as never, getClient as never);
  // Through the schema first, as the SDK does.
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name)!;
    return tool.handler(tool.config.inputSchema.parse(args));
  };
  return { calls, tools, call };
}

/** Every argument of every tool, so a wrong name anywhere fails. */
const EVERYTHING: Record<string, Record<string, unknown>> = {
  calendar_list_calendars: { page_size: 5, page_token: "p" },
  calendar_list_events: {
    calendar_id: "c", start: "2027-03-04T10:00:00", end: "2027-03-05T10:00:00", time_zone: "Europe/Zurich",
    text: "standup", order_by: "startTime", page_size: 5, page_token: "p",
  },
  calendar_search_events: { query: "dentist", page_size: 5, page_token: "p" },
  calendar_get_event: { event_id: "e", calendar_id: "c" },
  calendar_create_event: {
    title: "T", start: "2027-03-04T10:00:00", end: "2027-03-04T11:00:00", calendar_id: "c",
    attendees: [{ email: "guest@example.test", optional: true }], recurrence: ["RRULE:FREQ=DAILY;COUNT=2"],
    time_zone: "Europe/Zurich", all_day: false, description: "D", location: "L", add_meet_link: true,
    availability: "free", visibility: "private", reminders: [], notify: "external_only",
  },
  calendar_update_event: {
    event_id: "e", calendar_id: "c", title: "T", start: "2027-03-04T10:00:00", end: "2027-03-04T11:00:00",
    add_attendees: [{ email: "guest@example.test" }], remove_attendees: ["old@example.test"],
    time_zone: "Europe/Zurich", all_day: false, description: "D", location: "L", add_meet_link: true,
    availability: "busy", visibility: "default", reminders: [{ method: "popup", minutes: 10 }], notify: "none",
  },
  calendar_respond_to_event: { event_id: "e", calendar_id: "c", response: "declined", comment: "Away", notify: "all" },
  calendar_delete_event: { event_id: "e", calendar_id: "c", notify: "all", confirm: true },
};

describe("argument mapping", () => {
  it("covers every registered tool", () => {
    expect([...harness().tools.keys()].sort()).toEqual(Object.keys(EVERYTHING).sort());
  });

  it.each(Object.entries(EVERYTHING))("%s sends only arguments Google's tool takes", async (name, args) => {
    const { calls, call } = harness();
    expect((await call(name, { ...args, account: "owner@example.test" })).isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    const google = GOOGLE_TOOLS[calls[0]!.name]!;
    expect(calls[0]).toMatchObject({ server: "calendar", account: "owner@example.test" });
    expect(google.properties).toEqual(expect.arrayContaining(Object.keys(calls[0]!.args)));
    expect(Object.keys(calls[0]!.args)).toEqual(expect.arrayContaining(google.required));
    // Nothing the caller said is dropped: one Google argument per argument given,
    // except confirm (ours alone) and an empty reminder list (which takes two).
    const extra = (name === "calendar_delete_event" ? -1 : 0) + (name === "calendar_create_event" ? 1 : 0);
    expect(Object.keys(calls[0]!.args)).toHaveLength(Object.keys(args).length + extra);
  });

  it("translates values into Google's enums and shapes", async () => {
    const { calls, call } = harness();
    await call("calendar_create_event", EVERYTHING.calendar_create_event!);
    expect(calls[0]!.args).toMatchObject({
      summary: "T",
      startTime: "2027-03-04T10:00:00",
      attendees: [{ email: "guest@example.test", optionalAttendee: true }],
      availability: "AVAILABILITY_FREE",
      notificationLevel: "EXTERNAL_ONLY",
      overrideReminders: [],
      useDefaultReminders: false,
    });
  });

  it("leaves out what the caller left out, so an update cannot blank a field", async () => {
    const { calls, call } = harness();
    await call("calendar_update_event", { event_id: "e", location: "Room 2" });
    expect(calls[0]!.args).toEqual({ eventId: "e", location: "Room 2" });
    await call("calendar_update_event", { event_id: "e", description: "" });
    expect(calls[1]!.args).toEqual({ eventId: "e", description: "" });
  });
});

describe("safety", () => {
  it("does not reach Google for a delete without confirm: true", async () => {
    const { calls, call } = harness();
    expect((await call("calendar_delete_event", { event_id: "e" })).isError).toBe(true);
    expect((await call("calendar_delete_event", { event_id: "e", confirm: false })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("marks only the reads read-only", () => {
    const { tools } = harness();
    const readOnly = [...tools].filter(([, t]) => t.config.annotations.readOnlyHint).map(([name]) => name);
    expect(readOnly.sort()).toEqual(["calendar_get_event", "calendar_list_calendars", "calendar_list_events", "calendar_search_events"]);
    expect(tools.get("calendar_delete_event")!.config.annotations.destructiveHint).toBe(true);
  });

  it("is off until switched on", () => {
    expect(defaultServiceToggles().calendar).toBe(false);
  });

  it("shows Google's failure to the caller as an error", async () => {
    const { call } = harness(() => {
      throw new GoogleMcpError("Google Calendar: Event not found.");
    });
    expect(await call("calendar_get_event", { event_id: "e" })).toEqual({
      content: [{ type: "text", text: "Google Calendar: Event not found." }],
      isError: true,
    });
  });
});

describe("the catalog", () => {
  it("survives the SDK's JSON Schema conversion", async () => {
    const server = new McpServer({ name: "probe", version: "0" });
    registerCalendarReadTools(server, (async () => ({})) as never);
    registerCalendarWriteTools(server, (async () => ({})) as never);
    const list = (
      server.server as unknown as {
        _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<{ tools: { name: string; inputSchema: { properties: Record<string, { type?: string; items?: { required?: string[] } }>; required?: string[] } }[] }>>;
      }
    )._requestHandlers.get("tools/list")!;
    const tools = new Map((await list({ method: "tools/list", params: {} }, {})).tools.map((t) => [t.name, t.inputSchema]));
    expect(tools.size).toBe(8);
    const create = tools.get("calendar_create_event")!;
    expect(create.required!.sort()).toEqual(["end", "start", "title"]);
    expect(create.properties.attendees!.items!.required).toEqual(["email"]);
  });
});
