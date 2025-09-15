Local Calendar MCP Server

Endpoints/Transport
- WebSocket MCP: ws://localhost:8787/mcp (requires Authorization: Bearer dev-token)
- Health: GET /health

Tools
- check_calendar_availability(startIso, endIso, durationMinutes?, timezone?) -> { slots: [{startIso,endIso}] }
- book_appointment(startIso, endIso, title, attendees?, description?, location?) -> { status: 'booked', event }

Dev
1) Copy .env.example to .env and set MCP_AUTH_TOKEN and optional BOOK_WEBHOOK_URL
2) npm run build
3) npm start

Vapi MCP Tool config
- serverUrl: wss://<your-domain>/mcp (use a tunnel for local dev)
- headers: { Authorization: "Bearer <your token>" }

