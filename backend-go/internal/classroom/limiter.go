package classroom

import (
	"container/list"
	"math"
	"sync"
	"time"
)

type limiterBucket struct {
	key   string
	count int
	until time.Time
	elem  *list.Element
}

type fixedWindowLimiter struct {
	mu      sync.Mutex
	max     int
	window  time.Duration
	buckets map[string]*limiterBucket
	order   *list.List
	nowFn   func() time.Time
}

func newFixedWindowLimiter(maxHits int, window time.Duration, nowFn func() time.Time) *fixedWindowLimiter {
	return &fixedWindowLimiter{
		max:     maxHits,
		window:  window,
		buckets: make(map[string]*limiterBucket),
		order:   list.New(),
		nowFn:   nowFn,
	}
}

func (l *fixedWindowLimiter) pruneLocked(now time.Time) {
	for f := l.order.Front(); f != nil; {
		n := f.Next()
		b := f.Value.(*limiterBucket)
		if b.until.After(now) {
			break
		}
		l.order.Remove(f)
		delete(l.buckets, b.key)
		f = n
	}
}

func (l *fixedWindowLimiter) isBlocked(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, ok := l.buckets[key]
	if !ok {
		return false, 0
	}
	if !b.until.After(now) {
		l.order.Remove(b.elem)
		delete(l.buckets, key)
		return false, 0
	}
	if b.count >= l.max {
		return true, max(1, int(math.Ceil(b.until.Sub(now).Seconds())))
	}
	return false, 0
}

func (l *fixedWindowLimiter) take(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, ok := l.buckets[key]
	if !ok && len(l.buckets) >= maxJoinLimiterBuckets {
		l.pruneLocked(now)
		if len(l.buckets) >= maxJoinLimiterBuckets {
			return false, int(math.Ceil(l.window.Seconds()))
		}
	}
	if !ok || !b.until.After(now) {
		if ok {
			l.order.Remove(b.elem)
		}
		nb := &limiterBucket{key: key, count: 1, until: now.Add(l.window)}
		nb.elem = l.order.PushBack(nb)
		l.buckets[key] = nb
		return true, 0
	}
	b.count++
	if b.count <= l.max {
		return true, 0
	}
	return false, max(1, int(math.Ceil(b.until.Sub(now).Seconds())))
}

func (l *fixedWindowLimiter) recordFailure(key string) {
	_, _ = l.take(key)
}
