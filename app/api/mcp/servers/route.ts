import { SERVERS } from "@/lib/mcp/registry";

export async function GET() {
  return Response.json(
    SERVERS.map((s) => ({
      id: s.id,
      name: s.name,
      transport: s.transport,
    })),
  );
}
