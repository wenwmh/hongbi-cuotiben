package httpx

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func (s *Server) enrichAdminEnginesProbeState(ctx context.Context, list []AdminEngineSummary) error {
	if len(list) == 0 || s.pool == nil {
		return nil
	}
	ids := make([]string, len(list))
	for i := range list {
		ids[i] = list[i].ID
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, encrypted_key, last_test_status, last_tested_at, vision_verified, vision_tested_at, tested_config_fingerprint
		FROM providers
		WHERE id = ANY($1::text[])`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()

	type rowState struct {
		encKey         string
		lastStatus     *string
		lastTestedAt   *time.Time
		visionVerified bool
		visionTestedAt *time.Time
		testedFP       *string
	}
	byID := make(map[string]rowState, len(ids))
	for rows.Next() {
		var id string
		var st rowState
		if err := rows.Scan(&id, &st.encKey, &st.lastStatus, &st.lastTestedAt, &st.visionVerified, &st.visionTestedAt, &st.testedFP); err != nil {
			return err
		}
		byID[id] = st
	}
	if err := rows.Err(); err != nil {
		return err
	}

	for i := range list {
		st, ok := byID[list[i].ID]
		if !ok {
			continue
		}
		list[i].HasAPIKey = strings.TrimSpace(st.encKey) != ""
		if st.lastStatus != nil && strings.TrimSpace(*st.lastStatus) != "" {
			statusCopy := strings.TrimSpace(*st.lastStatus)
			list[i].LastTestStatus = &statusCopy
		}
		if st.lastTestedAt != nil {
			v := FormatTime(*st.lastTestedAt)
			list[i].LastTestedAt = &v
		}
		if st.visionTestedAt != nil {
			v := FormatTime(*st.visionTestedAt)
			list[i].VisionTestedAt = &v
		}
		fp := ""
		if st.testedFP != nil {
			fp = strings.TrimSpace(*st.testedFP)
		}
		if fp == "" {
			list[i].VisionVerified = nil
			continue
		}
		keySource := st.encKey
		if s.box != nil && strings.TrimSpace(st.encKey) != "" {
			if plain, err := s.box.Open(st.encKey, list[i].ID); err == nil {
				keySource = plain
			}
		}
		sum := sha256.Sum256([]byte(keySource))
		curFP := providers.ComputeConfigFingerprint(list[i].API, list[i].BaseURL, list[i].Model, hex.EncodeToString(sum[:]))
		if curFP != fp {
			list[i].ProbeStale = true
			list[i].VisionVerified = nil
		} else {
			list[i].ProbeStale = false
			if st.visionTestedAt != nil {
				vv := st.visionVerified
				list[i].VisionVerified = &vv
			} else {
				list[i].VisionVerified = nil
			}
		}
	}
	return nil
}
