import { getAutoRoute } from "@/lib/v4-predictor/autoRoute";

export async function GET(request: Request) {
  return getAutoRoute(request, "v6");
}
