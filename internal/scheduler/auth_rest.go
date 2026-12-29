package scheduler

import (
	"regexp"
	"time"
)

// What magpie reads in a 401 or 403 before counting it against a key; see its
// internal/gateway/routing.go `concurrentLimitWords` and fallback.go `scopeWords`
// at 723028d85. Both take the lower-cased body.
var (
	concurrentWords = regexp.MustCompile(`concurrent.?(?:requests?|calls?|connections?).?limit|concurrency.?limit|too many concurrent|并发(?:请求|数)?(?:过多|过高|超限|达到上限|限制)`)
	// A plan's window or a spent balance beside those words means more than a
	// request count that clears as soon as one finishes.
	concurrentLongWords = regexp.MustCompile(`usage.?limit|limit.{0,24}resets|per.?(?:hour|day|week|month)|\bhours?\b|hourly|daily|weekly|monthly|quota|allowance|balance|credit|额度|用量|套餐|余额|欠费|小时|每天|每日|每周|每月`)
	// One endpoint the key may not use says nothing about the rest.
	scopeWords = regexp.MustCompile(`\bmissing scopes?\s*:`)
)

func concurrentLimit(body string) bool {
	return concurrentWords.MatchString(body) && !concurrentLongWords.MatchString(body)
}

// authBanReason marks an auth rest in key_bans.json.
const authBanReason = "auth"

// authStrikes counts a key's authentication failures since it last answered.
type authStrikes struct {
	count int
	until time.Time // the rest the latest strike started
}

// authRest doubles from a minute up to the configured ceiling, as magpie does for
// an API key (#10949): a relay's passing refusal costs a minute, a dead key soon
// rests the whole ceiling.
func authRest(strikes int, ceiling time.Duration) time.Duration {
	wait := time.Minute << min(strikes-1, 20)
	return min(wait, ceiling)
}

// strikeLocked rests a key for an authentication failure and returns how long it
// rests. Requests already in flight fail together; they are one strike.
func (m *CooldownManager) strikeLocked(target string, ceiling time.Duration, now time.Time) time.Duration {
	strikes := m.auth[target]
	if now.Before(strikes.until) {
		return strikes.until.Sub(now)
	}
	strikes.count++
	wait := authRest(strikes.count, ceiling)
	strikes.until = now.Add(wait)
	m.auth[target] = strikes
	if strikes.until.After(m.cooldowns[target]) {
		m.cooldowns[target] = strikes.until
	}
	return wait
}

// keyAnswered forgets a key's strikes once it serves a request.
func (m *CooldownManager) keyAnswered(provider, keyID string) {
	target := KeyTarget(provider, keyID)
	m.mu.RLock()
	_, struck := m.auth[target]
	m.mu.RUnlock()
	if struck {
		m.mu.Lock()
		delete(m.auth, target)
		m.mu.Unlock()
	}
}
