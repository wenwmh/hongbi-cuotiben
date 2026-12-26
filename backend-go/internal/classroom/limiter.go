package classroom

import (
	"container/list"
	"context"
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

func (l *fixedWindowLimiter) deleteLocked(b *limiterBucket) {
	if b.elem != nil {
		l.order.Remove(b.elem)
		b.elem = nil
	}
	delete(l.buckets, b.key)
}

func (l *fixedWindowLimiter) pruneLocked(now time.Time) {
	for f := l.order.Front(); f != nil; {
		n := f.Next()
		b := f.Value.(*limiterBucket)
		if b.until.After(now) {
			break
		}
		l.deleteLocked(b)
		f = n
	}
}

func (l *fixedWindowLimiter) evictOldestLocked() {
	if f := l.order.Front(); f != nil {
		l.deleteLocked(f.Value.(*limiterBucket))
	}
}

func (l *fixedWindowLimiter) putFreshLocked(key string, now time.Time) {
	if prev, ok := l.buckets[key]; ok {
		l.deleteLocked(prev)
	}
	nb := &limiterBucket{key: key, count: 1, until: now.Add(l.window)}
	nb.elem = l.order.PushBack(nb)
	l.buckets[key] = nb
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
		l.deleteLocked(b)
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
			return false, max(1, int(math.Ceil(l.window.Seconds())))
		}
	}
	if !ok || !b.until.After(now) {
		l.putFreshLocked(key, now)
		return true, 0
	}
	b.count++
	if b.count <= l.max {
		return true, 0
	}
	return false, max(1, int(math.Ceil(b.until.Sub(now).Seconds())))
}

// refund runs before releasing the exclusive archive slot, so a later
// request cannot have started a new window for this key.
func (l *fixedWindowLimiter) refund(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if b := l.buckets[key]; b != nil {
		b.count--
		if b.count == 0 {
			l.deleteLocked(b)
		}
	}
}

// recordFailure evicts the oldest bucket when at capacity instead of failing open.
func (l *fixedWindowLimiter) recordFailure(key string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, ok := l.buckets[key]
	if !ok && len(l.buckets) >= maxJoinLimiterBuckets {
		l.pruneLocked(now)
		if len(l.buckets) >= maxJoinLimiterBuckets {
			l.evictOldestLocked()
		}
	}
	if !ok || !b.until.After(now) {
		l.putFreshLocked(key, now)
		return 1
	}
	b.count++
	return b.count
}

type pdfFlightCall struct {
	done chan struct{}
	val  []byte
	err  error
}

type pdfFlightGroup struct {
	mu    sync.Mutex
	calls map[string]*pdfFlightCall
}

func newPDFFlightGroup() *pdfFlightGroup {
	return &pdfFlightGroup{calls: make(map[string]*pdfFlightCall)}
}

func (g *pdfFlightGroup) do(ctx context.Context, key string, fn func(context.Context) ([]byte, error)) ([]byte, error) {
	g.mu.Lock()
	if c, ok := g.calls[key]; ok {
		g.mu.Unlock()
		select {
		case <-c.done:
			return c.val, c.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	c := &pdfFlightCall{done: make(chan struct{})}
	g.calls[key] = c
	g.mu.Unlock()

	go func() {
		fCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), pdfSingleflightTimeout)
		defer cancel()
		c.val, c.err = fn(fCtx)
		g.mu.Lock()
		delete(g.calls, key)
		g.mu.Unlock()
		close(c.done)
	}()

	select {
	case <-c.done:
		return c.val, c.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
