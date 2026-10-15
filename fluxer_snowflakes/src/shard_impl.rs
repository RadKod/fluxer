// SPDX-License-Identifier: AGPL-3.0-or-later

use crate::generator::{MAX_WORKER_ID, SnowflakeGenerator};
use crate::types::{SERVICE_NAME, SnowflakeRequest, SnowflakeResponse};
use fluxer_svc::shard::ShardService;
use tokio::sync::Mutex;

pub const MAX_BATCH_SIZE: u32 = 512;
pub const WORKER_ID_OFFSET_ENV: &str = "FLUXER_SNOWFLAKES_WORKER_ID_OFFSET";

/// The worker ID a shard stamps into its snowflakes: its shard ID plus an optional offset.
/// The offset keeps independent deployments that share one database on disjoint worker IDs.
pub fn worker_id(shard_id: u32, shard_count: u32, offset: Option<&str>) -> anyhow::Result<u32> {
    let Some(offset) = offset else {
        return Ok(shard_id);
    };
    let offset = offset
        .trim()
        .parse::<u32>()
        .map_err(|error| anyhow::anyhow!("invalid {WORKER_ID_OFFSET_ENV}: {error}"))?;
    let highest = u64::from(offset) + u64::from(shard_count.saturating_sub(1));
    if highest > u64::from(MAX_WORKER_ID) {
        anyhow::bail!(
            "{WORKER_ID_OFFSET_ENV} ({offset}) plus FLUXER_SVC_SHARD_COUNT ({shard_count}) minus 1 exceeds max worker id {MAX_WORKER_ID}"
        );
    }
    Ok(offset + shard_id)
}

pub struct SnowflakesShard {
    generator: Mutex<SnowflakeGenerator>,
}

impl SnowflakesShard {
    pub fn new(worker_id: u32) -> anyhow::Result<Self> {
        if worker_id > MAX_WORKER_ID {
            anyhow::bail!("snowflake shard id {worker_id} exceeds max worker id {MAX_WORKER_ID}");
        }
        Ok(Self {
            generator: Mutex::new(SnowflakeGenerator::new(worker_id)?),
        })
    }

    async fn generate_batch(&self, count: u32) -> anyhow::Result<SnowflakeResponse> {
        if count == 0 || count > MAX_BATCH_SIZE {
            anyhow::bail!("batch count must be between 1 and {MAX_BATCH_SIZE}");
        }
        let mut generator = self.generator.lock().await;
        let ids = generator
            .generate_many(count)
            .await?
            .into_iter()
            .map(|id| id.to_string())
            .collect();
        Ok(SnowflakeResponse { ids })
    }
}

impl ShardService for SnowflakesShard {
    type Request = SnowflakeRequest;
    type Response = SnowflakeResponse;

    fn service_name(&self) -> &str {
        SERVICE_NAME
    }

    async fn handle(&self, request: SnowflakeRequest) -> anyhow::Result<SnowflakeResponse> {
        match request {
            SnowflakeRequest::GenerateBatch { count, .. } => self.generate_batch(count).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generator::parse_snowflake;

    #[tokio::test]
    async fn shard_generates_requested_batch() {
        let shard = SnowflakesShard::new(12).unwrap();
        let response = shard
            .handle(SnowflakeRequest::GenerateBatch {
                count: 8,
                routing_key: None,
            })
            .await
            .unwrap();
        assert_eq!(response.ids.len(), 8);
        let mut previous = 0;
        for id in response.ids {
            let parsed_id = id.parse::<u64>().unwrap();
            assert!(parsed_id > previous);
            assert_eq!(parse_snowflake(parsed_id).worker_id, 12);
            previous = parsed_id;
        }
    }

    #[tokio::test]
    async fn shard_rejects_empty_and_oversized_batches() {
        let shard = SnowflakesShard::new(0).unwrap();
        assert!(
            shard
                .handle(SnowflakeRequest::GenerateBatch {
                    count: 0,
                    routing_key: None,
                })
                .await
                .is_err()
        );
        assert!(
            shard
                .handle(SnowflakeRequest::GenerateBatch {
                    count: MAX_BATCH_SIZE + 1,
                    routing_key: None,
                })
                .await
                .is_err()
        );
    }

    #[test]
    fn shard_id_must_fit_worker_bits() {
        assert!(SnowflakesShard::new(MAX_WORKER_ID).is_ok());
        assert!(SnowflakesShard::new(MAX_WORKER_ID + 1).is_err());
    }

    #[test]
    fn worker_id_is_the_shard_id_without_an_offset() {
        assert_eq!(3, worker_id(3, 4, None).unwrap());
        assert_eq!(0, worker_id(0, 1, None).unwrap());
    }

    #[test]
    fn worker_id_adds_the_offset_to_the_shard_id() {
        assert_eq!(512, worker_id(0, 2, Some("512")).unwrap());
        assert_eq!(513, worker_id(1, 2, Some(" 512 ")).unwrap());
        assert_eq!(MAX_WORKER_ID, worker_id(511, 512, Some("512")).unwrap());
    }

    #[test]
    fn worker_id_rejects_an_offset_that_pushes_any_shard_past_the_worker_bits() {
        assert!(worker_id(0, 513, Some("512")).is_err());
        assert!(worker_id(0, 1, Some("1024")).is_err());
        assert!(worker_id(0, 2, Some(&u32::MAX.to_string())).is_err());
    }

    #[test]
    fn worker_id_rejects_a_malformed_offset() {
        assert!(worker_id(0, 1, Some("abc")).is_err());
        assert!(worker_id(0, 1, Some("-1")).is_err());
    }

    #[tokio::test]
    async fn shard_stamps_the_offset_worker_id_into_generated_ids() {
        let shard = SnowflakesShard::new(worker_id(1, 2, Some("512")).unwrap()).unwrap();
        let response = shard
            .handle(SnowflakeRequest::GenerateBatch {
                count: 1,
                routing_key: None,
            })
            .await
            .unwrap();
        let id = response.ids[0].parse::<u64>().unwrap();
        assert_eq!(513, parse_snowflake(id).worker_id);
    }
}
