use std::time::Duration;

pub struct Config {
    pub max_concurrent_requests: usize,
    pub request_timeout: Duration,
    pub max_retries: u32,
    pub pool_idle_per_host: usize,
    pub verify_tls: bool,
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            max_concurrent_requests: env_usize("MAX_CONCURRENT_REQUESTS", 10000),
            request_timeout: Duration::from_millis(env_u64("REQUEST_TIMEOUT_MS", 5000)),
            max_retries: env_u32("MAX_RETRIES", 3),
            pool_idle_per_host: env_usize("POOL_IDLE_PER_HOST", 50),
            verify_tls: env_bool("VERIFY_TLS", true),
        }
    }
}

fn env_usize(key: &str, default: usize) -> usize {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn env_u32(key: &str, default: u32) -> u32 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn env_bool(key: &str, default: bool) -> bool {
    std::env::var(key)
        .ok()
        .map(|v| !matches!(v.to_lowercase().as_str(), "0" | "false" | "no"))
        .unwrap_or(default)
}
