import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import fetch from 'node-fetch';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { google, calendar_v3 } from 'googleapis';
import { parse as chronoParse } from 'chrono-node';
import { DateTime } from 'luxon';

const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || 'dev-token';
const PORT = Number(process.env.PORT || 8787);
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/auth/google/callback`;
const GOOGLE_TOKENS_PATH = process.env.GOOGLE_TOKENS_PATH || path.join(process.cwd(), '.tokens', 'google.json');
const DEFAULT_TZ = process.env.DEFAULT_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

// Define tool schemas
const CheckAvailabilityInput = z.object({
  startIso: z.string().describe('Start of range in ISO 8601 or natural language').optional(),
  endIso: z.string().describe('End of range in ISO 8601 or natural language').optional(),
  durationMinutes: z.number().int().positive().default(30).describe('Desired slot length in minutes'),
  timezone: z.string().default(DEFAULT_TZ).describe('IANA timezone for slot presentation'),
  // Natural language support
  startText: z.string().optional().describe('Natural language start, e.g., "tomorrow 9am"'),
  endText: z.string().optional().describe('Natural language end, e.g., "tomorrow noon"'),
  whenText: z.string().optional().describe('Single phrase describing a window, e.g., "next Tuesday afternoon"'),
});

const BookAppointmentInput = z.object({
  startIso: z.string().describe('Start of meeting in ISO 8601 or natural language').optional(),
  endIso: z.string().describe('End of meeting in ISO 8601 or natural language').optional(),
  title: z.string().min(1).describe('Event title/subject'),
  attendees: z.array(z.string().email()).default([]).describe('List of attendee emails'),
  description: z.string().optional().describe('Optional event description'),
  location: z.string().optional().describe('Optional location or meeting link'),
  timezone: z.string().optional().describe('IANA timezone for the event (e.g., America/New_York)'),
  // Natural language support
  whenText: z.string().optional().describe('Natural language time like "tomorrow 10:30 for 30 minutes"'),
  durationMinutes: z.number().int().positive().optional().describe('Duration when using whenText'),
});

type AvailabilityInput = z.infer<typeof CheckAvailabilityInput>;
type BookInput = z.infer<typeof BookAppointmentInput>;

// In-memory fake calendar for demo purposes
const existingEvents: { start: Date; end: Date; title: string }[] = [];

function listOpenSlots({ startIso, endIso, durationMinutes }: AvailabilityInput) {
  const start = new Date(startIso!);
  const end = new Date(endIso!);
  const slots: { startIso: string; endIso: string }[] = [];
  const millis = durationMinutes * 60 * 1000;

  for (let t = start.getTime(); t + millis <= end.getTime(); t += millis) {
    const slotStart = new Date(t);
    const slotEnd = new Date(t + millis);
    const overlaps = existingEvents.some((ev) => !(slotEnd <= ev.start || slotStart >= ev.end));
    if (!overlaps) {
      slots.push({ startIso: slotStart.toISOString(), endIso: slotEnd.toISOString() });
    }
  }
  return slots;
}

function addEvent({ startIso, endIso, title }: { startIso: string; endIso: string; title: string }) {
  const start = new Date(startIso);
  const end = new Date(endIso);
  const conflict = existingEvents.some((ev) => !(end <= ev.start || start >= ev.end));
  if (conflict) {
    throw new Error('Requested time conflicts with an existing event');
  }
  existingEvents.push({ start, end, title });
}

// Parsing helpers
function toIsoFromText(text: string, timezone: string, base?: Date): string | null {
  const now = DateTime.now().setZone(timezone);
  const ref = base || now.toJSDate();
  const results = chronoParse(text, ref);
  if (!results || results.length === 0) return null;
  const r = results[0]!;
  const start = r.date();
  // Use Luxon to set zone and produce ISO with offset
  const dt = DateTime.fromJSDate(start).setZone(timezone);
  return dt.toISO({ suppressMilliseconds: true }) || null;
}

function dayPartWindow(text: string, timezone: string): { startIso: string; endIso: string } | null {
  const lower = text.toLowerCase();
  const dayPart = lower.includes('morning') ? 'morning' : lower.includes('afternoon') ? 'afternoon' : lower.includes('evening') ? 'evening' : null;
  const parsedDateIso = toIsoFromText(text.replace(/morning|afternoon|evening/gi, '').trim(), timezone);
  if (!dayPart || !parsedDateIso) return null;
  const date = DateTime.fromISO(parsedDateIso).setZone(timezone);
  const base = date.startOf('day');
  let start = base.set({ hour: 9, minute: 0 });
  let end = base.set({ hour: 12, minute: 0 });
  if (dayPart === 'afternoon') {
    start = base.set({ hour: 13, minute: 0 });
    end = base.set({ hour: 17, minute: 0 });
  } else if (dayPart === 'evening') {
    start = base.set({ hour: 17, minute: 0 });
    end = base.set({ hour: 21, minute: 0 });
  }
  return { startIso: start.toISO({ suppressMilliseconds: true })!, endIso: end.toISO({ suppressMilliseconds: true })! };
}

function ensureIsoRangeFromText(input: AvailabilityInput): { startIso: string; endIso: string; durationMinutes: number; timezone: string } {
  const tz = input.timezone || DEFAULT_TZ;
  let startIso = input.startIso || null;
  let endIso = input.endIso || null;

  // whenText support (single phrase window)
  if (!startIso && !endIso && input.whenText) {
    const dp = dayPartWindow(input.whenText, tz);
    if (dp) return { ...dp, durationMinutes: input.durationMinutes, timezone: tz };
    // If no daypart, try parse a date only -> default work window 09:00-17:00
    const maybeDate = toIsoFromText(input.whenText, tz);
    if (maybeDate) {
      const d = DateTime.fromISO(maybeDate).setZone(tz);
      const s = d.startOf('day').set({ hour: 9 });
      const e = d.startOf('day').set({ hour: 17 });
      return { startIso: s.toISO({ suppressMilliseconds: true })!, endIso: e.toISO({ suppressMilliseconds: true })!, durationMinutes: input.durationMinutes, timezone: tz };
    }
  }

  if (!startIso && input.startText) startIso = toIsoFromText(input.startText, tz);
  if (!endIso && input.endText) {
    endIso = toIsoFromText(input.endText, tz);
    // If we only got a time of day, ensure end is after start by using same day; otherwise derive from start + duration
    if (!endIso && startIso) {
      const s = DateTime.fromISO(startIso).setZone(tz);
      const e = s.plus({ minutes: input.durationMinutes });
      endIso = e.toISO({ suppressMilliseconds: true });
    }
  }

  // If only a single phrase with a daypart was given in startText
  if (!startIso && !endIso && input.startText) {
    const dp = dayPartWindow(input.startText, tz);
    if (dp) return { ...dp, durationMinutes: input.durationMinutes, timezone: tz };
  }

  // If we parsed just a startIso, derive an end using duration
  if (startIso && !endIso) {
    const s = DateTime.fromISO(startIso).setZone(tz);
    const e = s.plus({ minutes: input.durationMinutes });
    endIso = e.toISO({ suppressMilliseconds: true });
  }

  if (!startIso || !endIso) throw new Error('Provide a window via start/end ISO, startText/endText, or whenText');
  return { startIso, endIso, durationMinutes: input.durationMinutes, timezone: tz };
}

function ensureIsoRangeForBooking(input: BookInput): { startIso: string; endIso: string; timezone: string } {
  const tz = input.timezone || DEFAULT_TZ;
  if (input.startIso && input.endIso) return { startIso: input.startIso, endIso: input.endIso, timezone: tz };

  // If only startIso provided, default to 30 minutes unless durationMinutes is provided
  if (input.startIso && !input.endIso) {
    const start = DateTime.fromISO(input.startIso).setZone(tz);
    const end = start.plus({ minutes: input.durationMinutes ?? 30 });
    return { startIso: start.toISO({ suppressMilliseconds: true })!, endIso: end.toISO({ suppressMilliseconds: true })!, timezone: tz };
  }

  if (input.whenText) {
    const startISO = toIsoFromText(input.whenText, tz);
    if (!startISO) throw new Error('Could not parse whenText');
    const duration = input.durationMinutes ?? 30;
    const start = DateTime.fromISO(startISO).setZone(tz);
    const end = start.plus({ minutes: duration });
    return { startIso: start.toISO({ suppressMilliseconds: true })!, endIso: end.toISO({ suppressMilliseconds: true })!, timezone: tz };
  }
  throw new Error('Provide startIso/endIso or whenText');
}

// Google Calendar helpers
function ensureTokensDir() {
  const dir = path.dirname(GOOGLE_TOKENS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function getOAuthClient() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    throw new Error('Missing GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET');
  }
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
}

function loadSavedTokens(): any | null {
  try {
    const raw = fs.readFileSync(GOOGLE_TOKENS_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function getGoogleCalendar(): Promise<calendar_v3.Calendar> {
  const oauth2Client = getOAuthClient();
  const saved = loadSavedTokens();
  if (!saved) throw new Error('Google not authorized');
  oauth2Client.setCredentials(saved);
  return google.calendar({ version: 'v3', auth: oauth2Client });
}

function isGoogleAuthorized(): boolean {
  return !!loadSavedTokens();
}

// Create high-level MCP server and register tools
const server = new McpServer({ name: 'local-calendar-mcp', version: '0.1.0' });

server.registerTool(
  'check_calendar_availability',
  {
    description:
      'Return available time slots within a range. Accepts ISO or natural language (startText/endText).',
    inputSchema: {
      startIso: z.string().datetime().optional(),
      endIso: z.string().datetime().optional(),
      durationMinutes: z.number().int().positive().optional(),
      timezone: z.string().optional(),
      startText: z.string().optional(),
      endText: z.string().optional(),
    },
    outputSchema: {
      slots: z.array(
        z.object({
          startIso: z.string(),
          endIso: z.string(),
        })
      ),
    },
  },
  async (args) => {
    const parsed = CheckAvailabilityInput.parse({
      startIso: (args as any).startIso,
      endIso: (args as any).endIso,
      durationMinutes: (args as any).durationMinutes ?? 30,
      timezone: (args as any).timezone ?? DEFAULT_TZ,
      startText: (args as any).startText,
      endText: (args as any).endText,
    });

    const normalized = ensureIsoRangeFromText(parsed);

    if (isGoogleAuthorized()) {
      const cal = await getGoogleCalendar();
      const fb = await cal.freebusy.query({
        requestBody: {
          timeMin: new Date(normalized.startIso).toISOString(),
          timeMax: new Date(normalized.endIso).toISOString(),
          items: [{ id: 'primary' }],
        },
      });
      const busy = (fb.data.calendars?.primary?.busy || []).map((b) => ({
        start: new Date(b.start as string),
        end: new Date(b.end as string),
      }));

      const rangeStart = new Date(normalized.startIso);
      const rangeEnd = new Date(normalized.endIso);
      const slotMs = normalized.durationMinutes * 60 * 1000;
      const slots: { startIso: string; endIso: string }[] = [];
      for (let t = rangeStart.getTime(); t + slotMs <= rangeEnd.getTime(); t += slotMs) {
        const s = new Date(t);
        const e = new Date(t + slotMs);
        const overlaps = busy.some((ev) => !(e <= ev.start || s >= ev.end));
        if (!overlaps) slots.push({ startIso: s.toISOString(), endIso: e.toISOString() });
      }
      return { structuredContent: { slots }, content: [{ type: 'text', text: 'ok' }] } as any;
    }

    const slots = listOpenSlots(normalized);
    return { structuredContent: { slots }, content: [{ type: 'text', text: 'ok' }] } as any;
  }
);

server.registerTool(
  'book_appointment',
  {
    description:
      'Create a new calendar event. Accepts ISO or natural language whenText plus durationMinutes.',
    inputSchema: {
      startIso: z.string().datetime().optional(),
      endIso: z.string().datetime().optional(),
      title: z.string().min(1),
      attendees: z.array(z.string().email()).optional(),
      description: z.string().optional(),
      location: z.string().optional(),
      timezone: z.string().optional(),
      whenText: z.string().optional(),
      durationMinutes: z.number().int().positive().optional(),
    },
    outputSchema: {
      status: z.string(),
      event: z.object({
        startIso: z.string(),
        endIso: z.string(),
        title: z.string(),
        attendees: z.array(z.string()).optional(),
        description: z.string().optional(),
        location: z.string().optional(),
        timezone: z.string().optional(),
      }),
    },
  },
  async (args) => {
    const parsed = BookAppointmentInput.parse({
      startIso: (args as any).startIso,
      endIso: (args as any).endIso,
      title: (args as any).title,
      attendees: (args as any).attendees ?? [],
      description: (args as any).description,
      location: (args as any).location,
      timezone: (args as any).timezone,
      whenText: (args as any).whenText,
      durationMinutes: (args as any).durationMinutes,
    });

    const range = ensureIsoRangeForBooking(parsed);

    if (isGoogleAuthorized()) {
      const cal = await getGoogleCalendar();
      // Conflict check via FreeBusy
      const fb = await cal.freebusy.query({
        requestBody: {
          timeMin: new Date(range.startIso).toISOString(),
          timeMax: new Date(range.endIso).toISOString(),
          items: [{ id: 'primary' }],
        },
      });
      const busy = fb.data.calendars?.primary?.busy || [];
      if (busy.length > 0) {
        return {
          structuredContent: { status: 'conflict', event: { ...parsed, startIso: range.startIso, endIso: range.endIso, timezone: range.timezone }, busy },
          content: [{ type: 'text', text: 'Requested time is busy' }],
        } as any;
      }
      const event: calendar_v3.Schema$Event = {
        summary: parsed.title,
        description: parsed.description ?? null,
        location: parsed.location ?? null,
        start: { dateTime: range.startIso, timeZone: range.timezone },
        end: { dateTime: range.endIso, timeZone: range.timezone },
        attendees: (parsed.attendees ?? []).map((email) => ({ email })),
      };
      await cal.events.insert({
        calendarId: 'primary',
        requestBody: event,
      });
    } else {
      try {
        addEvent({ startIso: range.startIso, endIso: range.endIso, title: parsed.title });
      } catch {
        return {
          structuredContent: { status: 'conflict', event: { ...parsed, startIso: range.startIso, endIso: range.endIso, timezone: range.timezone } },
          content: [{ type: 'text', text: 'Requested time is busy' }],
        } as any;
      }
    }

    const evt = { ...parsed, startIso: range.startIso, endIso: range.endIso, timezone: range.timezone };
    return { structuredContent: { status: 'booked', event: evt }, content: [{ type: 'text', text: 'ok' }] } as any;
  }
);

// Express app with Streamable HTTP transport (SSE GET + POST messaging)
const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.status(200).send('ok'));

// Google OAuth routes
app.get('/auth/google/status', (_req, res) => {
  res.json({ authorized: isGoogleAuthorized() });
});

app.get('/auth/google/start', (_req, res) => {
  try {
    const o = getOAuthClient();
    const scopes = [
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/calendar.events',
    ];
    const url = o.generateAuthUrl({ access_type: 'offline', scope: scopes, prompt: 'consent' });
    res.redirect(url);
  } catch (e: any) {
    res.status(500).send(e?.message || 'OAuth init failed');
  }
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    const code = req.query.code as string;
    if (!code) {
      res.status(400).send('Missing code');
      return;
    }
    const o = getOAuthClient();
    const { tokens } = await o.getToken(code);
    ensureTokensDir();
    fs.writeFileSync(GOOGLE_TOKENS_PATH, JSON.stringify(tokens, null, 2));
    res.send('Google authorization successful. You can close this tab.');
  } catch (e: any) {
    res.status(500).send(e?.message || 'OAuth callback failed');
  }
});

function isAuthorized(req: express.Request): boolean {
  const header = req.headers['authorization'];
  if (!header) return false;
  const token = Array.isArray(header) ? header[0] : header;
  return token === `Bearer ${AUTH_TOKEN}`;
}

// Store transports by session ID
const transports: Record<string, StreamableHTTPServerTransport> = {};

app.post('/mcp', async (req, res) => {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const sessionIdHeader = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
    let transport: StreamableHTTPServerTransport | undefined;

    if (sessionId && transports[sessionId]) {
      transport = transports[sessionId];
    } else if (!sessionId && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports[id] = transport!;
        },
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    } else {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Error handling MCP request:', error);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

app.get('/mcp', async (req, res) => {
  if (!isAuthorized(req)) {
    res.status(401).send('Unauthorized');
    return;
  }
  const sessionIdHeader = req.headers['mcp-session-id'];
  const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }
  const transport = transports[sessionId];
  await transport.handleRequest(req, res);
});

app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`MCP server listening on http://localhost:${PORT} (SSE+POST at /mcp)`);
});


