import { listTools } from "@/lib/mcp/client";
import { getServer } from "@/lib/mcp/registry";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const server = getServer(id);

  if (!server) {
    return Response.json({ error: "server 不存在" }, { status: 404 });
  }

  try {
    const tools = await listTools(server);
    return Response.json({ server: id, tools });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
