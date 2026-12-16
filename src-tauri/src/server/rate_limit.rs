use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const WINDOW_SECS: u64 = 60;
const MAX_MAP_KEYS: usize = 10_000;
const MAX_PIN_FAILURES_PER_STUDENT: usize = 5;
const MAX_IP_AUTH_FAILURES: usize = 30;
const MAX_IP_REQUESTS_PER_MIN: usize = 600;

#[derive(Default)]
struct RateLimiterState {
    pin_failures: HashMap<(String, String), Vec<Instant>>,
    ip_auth_failures: HashMap<String, Vec<Instant>>,
    ip_requests: HashMap<String, Vec<Instant>>,
}

/// In-memory sliding-window rate limiter protecting student PIN auth and classroom HTTP availability.
pub struct RateLimiter {
    inner: Mutex<RateLimiterState>,
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

fn prune_timestamps(list: &mut Vec<Instant>, cutoff: Instant) {
    list.retain(|&ts| ts >= cutoff);
}

fn evict_if_over_cap<K>(map: &mut HashMap<K, Vec<Instant>>, cutoff: Instant, max_keys: usize)
where
    K: Eq + std::hash::Hash + Clone,
{
    if map.len() <= max_keys {
        return;
    }
    map.retain(|_, list| {
        prune_timestamps(list, cutoff);
        !list.is_empty()
    });
    if map.len() <= max_keys {
        return;
    }

    let mut entries: Vec<(K, Option<Instant>)> = map
        .iter()
        .map(|(k, v)| (k.clone(), v.last().copied()))
        .collect();
    entries.sort_by_key(|(_, ts)| *ts);
    let to_remove = map.len() - max_keys;
    for (k, _) in entries.into_iter().take(to_remove) {
        map.remove(&k);
    }
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(RateLimiterState::default()),
        }
    }

    pub fn check_ip_request(&self, ip: &str) -> bool {
        self.check_ip_request_with_limit(ip, MAX_IP_REQUESTS_PER_MIN)
    }

    fn check_ip_request_with_limit(&self, ip: &str, limit: usize) -> bool {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        evict_if_over_cap(&mut guard.ip_requests, cutoff, MAX_MAP_KEYS.saturating_sub(1));

        let entry = guard.ip_requests.entry(ip.to_string()).or_default();
        prune_timestamps(entry, cutoff);
        if entry.len() >= limit {
            return false;
        }
        entry.push(now);
        true
    }

    pub fn is_student_pin_locked(&self, session_id: &str, student_id: &str) -> bool {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (session_id.to_string(), student_id.to_string());
        if let Some(entry) = guard.pin_failures.get_mut(&key) {
            prune_timestamps(entry, cutoff);
            return entry.len() >= MAX_PIN_FAILURES_PER_STUDENT;
        }
        false
    }

    pub fn is_ip_auth_locked(&self, ip: &str) -> bool {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.ip_auth_failures.get_mut(ip) {
            prune_timestamps(entry, cutoff);
            return entry.len() >= MAX_IP_AUTH_FAILURES;
        }
        false
    }

    /// Records a failed PIN attempt and returns `true` if the student's PIN is now locked out.
    pub fn record_auth_failure(&self, session_id: &str, student_id: &str, ip: &str) -> bool {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        evict_if_over_cap(
            &mut guard.pin_failures,
            cutoff,
            MAX_MAP_KEYS.saturating_sub(1),
        );
        evict_if_over_cap(
            &mut guard.ip_auth_failures,
            cutoff,
            MAX_MAP_KEYS.saturating_sub(1),
        );

        let ip_entry = guard.ip_auth_failures.entry(ip.to_string()).or_default();
        prune_timestamps(ip_entry, cutoff);
        ip_entry.push(now);

        if student_id.trim().is_empty() {
            return false;
        }

        let key = (session_id.to_string(), student_id.to_string());
        let stu_entry = guard.pin_failures.entry(key).or_default();
        prune_timestamps(stu_entry, cutoff);
        stu_entry.push(now);
        stu_entry.len() >= MAX_PIN_FAILURES_PER_STUDENT
    }

    pub fn clear_student_failures(&self, session_id: &str, student_id: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .pin_failures
            .remove(&(session_id.to_string(), student_id.to_string()));
    }

    pub fn locked_student_ids(&self, session_id: &str) -> HashSet<String> {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut locked = HashSet::new();
        for ((sess_id, stu_id), list) in &mut guard.pin_failures {
            if sess_id == session_id {
                prune_timestamps(list, cutoff);
                if list.len() >= MAX_PIN_FAILURES_PER_STUDENT {
                    locked.insert(stu_id.clone());
                }
            }
        }
        locked
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pin_lockout_and_clear() {
        let rl = RateLimiter::new();
        for i in 0..4 {
            let locked = rl.record_auth_failure("sess1", "stu1", "10.0.0.1");
            assert!(!locked, "attempt {i} should not lock yet");
            assert!(!rl.is_student_pin_locked("sess1", "stu1"));
        }
        let locked_5th = rl.record_auth_failure("sess1", "stu1", "10.0.0.1");
        assert!(locked_5th);
        assert!(rl.is_student_pin_locked("sess1", "stu1"));
        assert!(rl.locked_student_ids("sess1").contains("stu1"));

        rl.clear_student_failures("sess1", "stu1");
        assert!(!rl.is_student_pin_locked("sess1", "stu1"));
    }

    #[test]
    fn test_map_eviction_caps_at_10000_keys() {
        let rl = RateLimiter::new();
        for i in 0..10_250 {
            rl.check_ip_request(&format!("10.0.{}.{}", i / 256, i % 256));
        }
        let guard = rl.inner.lock().unwrap();
        assert!(guard.ip_requests.len() <= MAX_MAP_KEYS);
    }

    #[test]
    fn test_ip_burst_limit_blocks_overflow() {
        let rl = RateLimiter::new();
        assert!(rl.check_ip_request_with_limit("1.2.3.4", 3));
        assert!(rl.check_ip_request_with_limit("1.2.3.4", 3));
        assert!(rl.check_ip_request_with_limit("1.2.3.4", 3));
        assert!(!rl.check_ip_request_with_limit("1.2.3.4", 3));
    }
}
