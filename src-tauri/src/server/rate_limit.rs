use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const WINDOW_SECS: u64 = 60;
const MAX_MAP_KEYS: usize = 10_000;
const MAX_PIN_FAILURES_PER_STUDENT: usize = 5;
const PIN_BACKOFF_TIER1_SECS: u64 = 60;
const PIN_BACKOFF_TIER2_SECS: u64 = 300;
const PIN_BACKOFF_TIER3_SECS: u64 = 1800;
const MAX_IP_AUTH_FAILURES: usize = 30;
const MAX_TUNNEL_NAT_IP_AUTH_FAILURES: usize = 90;
const MAX_IP_REQUESTS_PER_MIN: usize = 600;
const MAX_TUNNEL_NAT_REQUESTS_PER_MIN: usize = 3_600;

#[derive(Default)]
struct PinFailureRecord {
    recent_attempts: Vec<Instant>,
    consecutive_failures: usize,
    locked_until: Option<Instant>,
}

#[derive(Default)]
struct RateLimiterState {
    pin_failures: HashMap<(String, String), PinFailureRecord>,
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

fn evict_pin_records_if_over_cap(
    map: &mut HashMap<(String, String), PinFailureRecord>,
    now: Instant,
    cutoff: Instant,
    max_keys: usize,
) {
    if map.len() <= max_keys {
        return;
    }
    map.retain(|_, rec| {
        prune_timestamps(&mut rec.recent_attempts, cutoff);
        rec.locked_until.is_some_and(|until| until > now) || !rec.recent_attempts.is_empty()
    });
    if map.len() <= max_keys {
        return;
    }

    let mut entries: Vec<((String, String), Option<Instant>)> = map
        .iter()
        .map(|(k, v)| (k.clone(), v.recent_attempts.last().copied()))
        .collect();
    entries.sort_by_key(|(_, ts)| *ts);
    let to_remove = map.len() - max_keys;
    for (k, _) in entries.into_iter().take(to_remove) {
        map.remove(&k);
    }
}

fn lockout_duration_for_consecutive(consecutive: usize) -> Option<Duration> {
    if consecutive >= MAX_PIN_FAILURES_PER_STUDENT * 3 {
        Some(Duration::from_secs(PIN_BACKOFF_TIER3_SECS))
    } else if consecutive >= MAX_PIN_FAILURES_PER_STUDENT * 2 {
        Some(Duration::from_secs(PIN_BACKOFF_TIER2_SECS))
    } else if consecutive >= MAX_PIN_FAILURES_PER_STUDENT {
        Some(Duration::from_secs(PIN_BACKOFF_TIER1_SECS))
    } else {
        None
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

    /// Classroom NAT-aware IP rate check: in Tunnel mode all lab PCs often share one public IP,
    /// so authenticated API / static runtime requests get a higher per-IP ceiling while
    /// non-tunnel (LAN/Localhost) keeps the strict per-host ceiling.
    pub fn check_ip_request_for_mode(&self, ip: &str, is_tunnel_nat: bool) -> bool {
        let limit = if is_tunnel_nat {
            MAX_TUNNEL_NAT_REQUESTS_PER_MIN
        } else {
            MAX_IP_REQUESTS_PER_MIN
        };
        self.check_ip_request_with_limit(ip, limit)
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

    pub fn pin_lockout_remaining_secs(&self, session_id: &str, student_id: &str) -> Option<u64> {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (session_id.to_string(), student_id.to_string());
        if let Some(rec) = guard.pin_failures.get_mut(&key) {
            prune_timestamps(&mut rec.recent_attempts, cutoff);
            if let Some(until) = rec.locked_until {
                if until > now {
                    return Some((until - now).as_secs().max(1));
                }
                rec.locked_until = None;
            }
        }
        None
    }

    pub fn is_student_pin_locked(&self, session_id: &str, student_id: &str) -> bool {
        self.pin_lockout_remaining_secs(session_id, student_id).is_some()
    }

    pub fn is_ip_auth_locked(&self, ip: &str) -> bool {
        self.is_ip_auth_locked_for_mode(ip, false)
    }

    pub fn is_ip_auth_locked_for_mode(&self, ip: &str, is_tunnel_nat: bool) -> bool {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let limit = if is_tunnel_nat {
            MAX_TUNNEL_NAT_IP_AUTH_FAILURES
        } else {
            MAX_IP_AUTH_FAILURES
        };
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.ip_auth_failures.get_mut(ip) {
            prune_timestamps(entry, cutoff);
            return entry.len() >= limit;
        }
        false
    }

    /// Records a failed PIN attempt with progressive per-student backoff (60s → 300s → 1800s)
    /// and returns `true` if the student's PIN is now locked out.
    pub fn record_auth_failure(&self, session_id: &str, student_id: &str, ip: &str) -> bool {
        let now = Instant::now();
        let cutoff = now - Duration::from_secs(WINDOW_SECS);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        evict_pin_records_if_over_cap(
            &mut guard.pin_failures,
            now,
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
        let rec = guard.pin_failures.entry(key).or_default();
        prune_timestamps(&mut rec.recent_attempts, cutoff);
        rec.recent_attempts.push(now);
        rec.consecutive_failures = rec.consecutive_failures.saturating_add(1);

        if rec.consecutive_failures % MAX_PIN_FAILURES_PER_STUDENT == 0
            || rec.recent_attempts.len() >= MAX_PIN_FAILURES_PER_STUDENT
        {
            if let Some(dur) = lockout_duration_for_consecutive(rec.consecutive_failures) {
                rec.locked_until = Some(now + dur);
                return true;
            }
        }
        rec.locked_until.is_some_and(|until| until > now)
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
        for ((sess_id, stu_id), rec) in &mut guard.pin_failures {
            if sess_id == session_id {
                prune_timestamps(&mut rec.recent_attempts, cutoff);
                if rec.locked_until.is_some_and(|until| until > now) {
                    locked.insert(stu_id.clone());
                } else {
                    rec.locked_until = None;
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
    fn test_pin_lockout_progressive_backoff_and_clear() {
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
        let rem1 = rl.pin_lockout_remaining_secs("sess1", "stu1").unwrap();
        assert!(rem1 <= PIN_BACKOFF_TIER1_SECS && rem1 >= 55);

        // Escalate to 10 consecutive failures -> tier 2 (300s)
        for _ in 0..5 {
            rl.record_auth_failure("sess1", "stu1", "10.0.0.1");
        }
        let rem2 = rl.pin_lockout_remaining_secs("sess1", "stu1").unwrap();
        assert!(rem2 > PIN_BACKOFF_TIER1_SECS && rem2 <= PIN_BACKOFF_TIER2_SECS);

        // Escalate to 15 consecutive failures -> tier 3 (1800s)
        for _ in 0..5 {
            rl.record_auth_failure("sess1", "stu1", "10.0.0.1");
        }
        let rem3 = rl.pin_lockout_remaining_secs("sess1", "stu1").unwrap();
        assert!(rem3 > PIN_BACKOFF_TIER2_SECS && rem3 <= PIN_BACKOFF_TIER3_SECS);

        rl.clear_student_failures("sess1", "stu1");
        assert!(!rl.is_student_pin_locked("sess1", "stu1"));
    }

    #[test]
    fn test_tunnel_nat_allows_higher_classroom_auth_ceiling() {
        let rl = RateLimiter::new();
        for i in 0..35 {
            rl.record_auth_failure("sess1", &format!("stu{i}"), "203.0.113.5");
        }
        assert!(rl.is_ip_auth_locked_for_mode("203.0.113.5", false));
        assert!(!rl.is_ip_auth_locked_for_mode("203.0.113.5", true));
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
