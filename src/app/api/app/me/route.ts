import { NextResponse, type NextRequest } from "next/server";
import { APP_CORS, appUserFromRequest, canControlDevices } from "@/lib/app-token";

// GET /api/app/me   (Authorization: Bearer <app token>)
// Who is signed in to the mobile app, and what their role lets them do.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: APP_CORS });
}

export async function GET(req: NextRequest) {
  const user = await appUserFromRequest(req);
  if (!user) {
    return NextResponse.json({ ok: false, error: "signed out" }, { status: 401, headers: APP_CORS });
  }
  return NextResponse.json(
    {
      ok: true,
      user: { name: user.name, email: user.email, role: user.role, active: user.active },
      can_control: canControlDevices(user),
    },
    { headers: APP_CORS }
  );
}
