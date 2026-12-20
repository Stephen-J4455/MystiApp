const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface OrderPackage {
  packageId: string;
  size: number;
  network: string;
  type: string;
  phone: string;
  callback?: string;
}

interface MakeOrdersRequest {
  packages: OrderPackage[];
}

interface OrderItem {
  id: string;
  packageId: string;
  phone: string;
  network: string;
  size: number;
  type: string;
  status: string;
  amount: number;
}

interface MakeOrdersResponse {
  status: boolean;
  message: string;
  statusCode: number;
  payload: {
    orderId: string;
    totalOrders: number;
    totalAmount: number;
    orders: OrderItem[];
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const apiKey = Deno.env.get("JEHUCA_API_KEY");
    if (!apiKey) {
      return new Response(
        JSON.stringify({
          success: false,
          error: "Jehuca API key not configured on server",
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const body = (await req.json()) as MakeOrdersRequest;

    if (!body.packages || !Array.isArray(body.packages) || body.packages.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          error: "Invalid request format",
          details: "packages is required and must be a non-empty array",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    for (const item of body.packages) {
      if (!await knownRecipient(item.phone)) {
        return Response.json({ success: false, deferred: true, reason: "new_number" }, { status: 202, headers: corsHeaders });
      }
    }
    const url = "https://backend.jehucale-business.com/api/orders";

    console.log("Making orders via Jehuca API, packages count:", body.packages.length);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "X-API-Key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const data: MakeOrdersResponse = await response.json();

    return new Response(JSON.stringify(data), {
      status: response.status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("Error making orders:", error);
    return new Response(
      JSON.stringify({
        success: false,
        error: "Failed to create orders",
        details: (error as Error).message,
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});

// Kept local for single-folder edge deployments. Fail closed on lookup errors.
async function knownRecipient(phone: string): Promise<boolean> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  if (!key) throw new Error("Missing service credentials");
  if (typeof phone !== "string" || phone.length > 40) throw new Error("Invalid recipient");
  const url = Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/mysti_known_recipient";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ p_phone: phone }),
        signal: AbortSignal.timeout(4000),
      });
      if (response.ok) {
        const known = await response.json();
        if (typeof known === "boolean") return known;
        console.warn("[Recipient] Invalid RPC result");
        break;
      }
      console.warn("[Recipient] RPC status", response.status);
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      console.warn("[Recipient] RPC failed", error instanceof Error ? error.name : "unknown");
    }
  }
  throw new Error("Recipient check unavailable");
}
