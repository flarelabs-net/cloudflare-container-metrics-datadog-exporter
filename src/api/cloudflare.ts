import { z } from "zod/v4";
import {
	Container,
	ContainersMetricsResponse,
	type MetricsGroup,
} from "../types";

export interface CloudflareApiConfig {
	accountId: string;
	apiToken: string;
	fetcher?: typeof fetch;
}

const ContainersListResponseSchema = z.object({
	success: z.boolean(),
	result: z.array(Container),
	errors: z.array(z.unknown()).optional(),
	messages: z.array(z.unknown()).optional(),
});

export interface GraphQLResponse<T> {
	data: T | null;
	errors: { message: string; path: string[] | null }[] | null;
}

const USER_AGENT = "cloudflare-container-metrics-datadog-exporter";

const CONTAINERS_METRICS_QUERY = `
query GetContainersMetrics($accountTag: string!, $datetimeStart: Time, $datetimeEnd: Time, $applicationId: string!) {
  viewer {
    accounts(filter: {accountTag: $accountTag}) {
      containersMetricsAdaptiveGroups(limit: 10000, filter: {applicationId: $applicationId, datetimeMinute_geq: $datetimeStart, datetimeMinute_lt: $datetimeEnd}) {
        max {
          memory
          cpuUtilization
          diskUsage
          diskAvailable
          containerUptime
        }
        sum {
          rxBytes
          txBytes
          cpuTimeSec
        }
        quantiles {
          memoryP50
          memoryP90
          memoryP99
          diskUsageP50
          diskUsageP90
          diskUsageP99
          cpuUtilizationP50
          cpuUtilizationP90
          cpuUtilizationP99
        }
        dimensions {
          datetimeMinute
          applicationId
          deploymentId
          placementId
          durableObjectId
        }
      }
    }
  }
}
`;

export class CloudflareApi {
	private readonly baseUrl = "https://api.cloudflare.com/client/v4";
	private readonly graphqlUrl = "https://api.cloudflare.com/client/v4/graphql";
	private readonly fetcher: typeof fetch;

	constructor(private readonly config: CloudflareApiConfig) {
		// Wrap fetch in arrow function to avoid "Illegal invocation" binding errors in Workers runtime
		this.fetcher = config.fetcher ?? ((...args) => fetch(...args));
	}

	private get headers(): HeadersInit {
		return {
			Authorization: `Bearer ${this.config.apiToken}`,
			"Content-Type": "application/json",
			"User-Agent": USER_AGENT,
		};
	}

	/**
	 * List all container applications in the account
	 */
	async listContainers(): Promise<Container[]> {
		const url = `${this.baseUrl}/accounts/${this.config.accountId}/containers/applications`;

		const response = await this.fetcher(url, {
			headers: this.headers,
		});

		if (!response.ok) {
			throw new Error(
				`Failed to list containers: ${response.status} ${response.statusText}`,
			);
		}

		const data = ContainersListResponseSchema.parse(await response.json());

		if (!data.success) {
			throw new Error(`API error: ${JSON.stringify(data.errors)}`);
		}

		return data.result;
	}

	/**
	 * Get metrics for a container application
	 * @param applicationId - Container application ID
	 * @param startTime - Start of the time range (defaults to 5 minutes ago)
	 * @param endTime - End of the time range (defaults to now)
	 */
	async getContainerMetrics(
		applicationId: string,
		startTime?: Date,
		endTime?: Date,
	): Promise<MetricsGroup[]> {
		const now = endTime ?? new Date();
		const start = startTime ?? new Date(now.getTime() - 5 * 60 * 1000);

		const variables = {
			accountTag: this.config.accountId,
			datetimeStart: start.toISOString(),
			datetimeEnd: now.toISOString(),
			applicationId: toAnalyticsApplicationId(applicationId),
		};

		const response = await this.fetcher(this.graphqlUrl, {
			method: "POST",
			headers: this.headers,
			body: JSON.stringify({
				query: CONTAINERS_METRICS_QUERY,
				variables,
			}),
		});

		if (!response.ok) {
			throw new Error(
				`GraphQL request failed: ${response.status} ${response.statusText}`,
			);
		}

		const data = ContainersMetricsResponse.parse(await response.json());

		if (data.errors && data.errors.length > 0) {
			console.error("GraphQL errors", {
				applicationId,
				errors: data.errors,
			});
			throw new Error(`GraphQL errors: ${JSON.stringify(data.errors)}`);
		}

		if (!data.data) {
			console.error("GraphQL returned null data", {
				applicationId,
				errors: data.errors,
			});
			throw new Error(
				"GraphQL returned null data. This may indicate an authentication or permission issue.",
			);
		}

		const groups =
			data.data.viewer?.accounts?.[0]?.containersMetricsAdaptiveGroups ?? [];

		console.log("Fetched container metrics", {
			applicationId,
			groupCount: groups.length,
		});

		return groups;
	}
}

/**
 * Create a CloudflareApi instance from environment variables
 */
export function createCloudflareApi(
	accountId: string,
	apiToken: string,
	fetcher?: typeof fetch,
): CloudflareApi {
	return new CloudflareApi({ accountId, apiToken, fetcher });
}

/**
 * The REST API returns Durable Object scheduled applications' ids without dashes,
 * but GraphQL Analytics keys applicationId as a dashed UUID, so an undashed id
 * matches no groups.
 */
export function toAnalyticsApplicationId(applicationId: string): string {
	const match =
		/^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(
			applicationId,
		);
	return match ? match.slice(1).join("-") : applicationId;
}
