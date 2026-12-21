package assets

import (
	"context"
	"sync"
	"time"
)

const defaultMaxPerUserUploads = 3

// UploadConcurrencyLimiter bounds simultaneous multipart streams globally and per-user
// to prevent slowloris slot starvation by any single user.
type UploadConcurrencyLimiter struct {
	mu             sync.Mutex
	active         int
	maxConcurrent  int
	maxQueued      int
	maxPerUser     int
	waitTimeout    time.Duration
	inFlightByUser map[string]int
	waiters        []chan struct{}
}

func NewUploadConcurrencyLimiter(maxConcurrent, maxQueued int, waitTimeout time.Duration) *UploadConcurrencyLimiter {
	if maxConcurrent < 1 {
		maxConcurrent = 10
	}
	if maxQueued < 0 {
		maxQueued = 24
	}
	if waitTimeout <= 0 {
		waitTimeout = 15 * time.Second
	}
	return &UploadConcurrencyLimiter{
		maxConcurrent:  maxConcurrent,
		maxQueued:      maxQueued,
		maxPerUser:     defaultMaxPerUserUploads,
		waitTimeout:    waitTimeout,
		inFlightByUser: make(map[string]int),
	}
}

func (l *UploadConcurrencyLimiter) Acquire(ctx context.Context, userID string) (func(), error) {
	l.mu.Lock()
	if userID != "" && l.maxPerUser > 0 && l.inFlightByUser[userID] >= l.maxPerUser {
		l.mu.Unlock()
		return nil, ErrTooManyRequests("您当前的并发上传任务过多，请稍后重试", 2)
	}
	if l.active < l.maxConcurrent {
		l.active++
		if userID != "" {
			l.inFlightByUser[userID]++
		}
		l.mu.Unlock()
		return l.releaser(userID), nil
	}
	if len(l.waiters) >= l.maxQueued {
		l.mu.Unlock()
		return nil, ErrServiceUnavailable("当前上传任务较多，请稍后重试")
	}
	if userID != "" {
		l.inFlightByUser[userID]++
	}
	ch := make(chan struct{})
	l.waiters = append(l.waiters, ch)
	l.mu.Unlock()

	timer := time.NewTimer(l.waitTimeout)
	defer timer.Stop()

	select {
	case <-ch:
		return l.releaser(userID), nil
	case <-ctx.Done():
		if l.removeWaiter(ch, userID) {
			return nil, ErrRequestTimeout("上传连接已断开")
		}
		l.releaser(userID)()
		return nil, ErrRequestTimeout("上传连接已断开")
	case <-timer.C:
		if l.removeWaiter(ch, userID) {
			return nil, ErrServiceUnavailable("当前上传队列繁忙，请稍后重试")
		}
		l.releaser(userID)()
		return nil, ErrServiceUnavailable("当前上传队列繁忙，请稍后重试")
	}
}

func (l *UploadConcurrencyLimiter) decrementUserLocked(userID string) {
	if userID == "" {
		return
	}
	if n := l.inFlightByUser[userID]; n <= 1 {
		delete(l.inFlightByUser, userID)
	} else {
		l.inFlightByUser[userID] = n - 1
	}
}

func (l *UploadConcurrencyLimiter) removeWaiter(target chan struct{}, userID string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for i, w := range l.waiters {
		if w == target {
			l.waiters = append(l.waiters[:i], l.waiters[i+1:]...)
			l.decrementUserLocked(userID)
			return true
		}
	}
	return false
}

func (l *UploadConcurrencyLimiter) releaser(userID string) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.decrementUserLocked(userID)
			if len(l.waiters) > 0 {
				next := l.waiters[0]
				l.waiters = l.waiters[1:]
				close(next)
				return
			}
			if l.active > 0 {
				l.active--
			}
		})
	}
}
