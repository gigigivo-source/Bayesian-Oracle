import { getAutoRoute } from "@/lib/v4-predictor/autoRoute";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return getAutoRoute(request, "v8");
}
