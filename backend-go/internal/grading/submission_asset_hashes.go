package grading

import (
	"context"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

// PageIndex is the immutable one-based uploaded file position. Resolve it
// against the submission's active document_pages only when building links.
type submissionAssetHashInput struct {
	PageIndex int32
	SHA256    string
	AssetKey  string
}

func streamedUploadHashes(files []streamedUploadFile) []submissionAssetHashInput {
	out := make([]submissionAssetHashInput, 0, len(files))
	for i, f := range files {
		out = append(out, submissionAssetHashInput{
			PageIndex: int32(i + 1),
			SHA256:    f.SHA256,
			AssetKey:  f.Asset.Key,
		})
	}
	return out
}

func persistedUploadHashes(assets []SourceAsset, fingerprints []uploadFingerprintItem) []submissionAssetHashInput {
	out := make([]submissionAssetHashInput, 0, len(assets))
	for i, asset := range assets {
		if i >= len(fingerprints) {
			break
		}
		out = append(out, submissionAssetHashInput{
			PageIndex: int32(i + 1),
			SHA256:    fingerprints[i].SHA256,
			AssetKey:  asset.Key,
		})
	}
	return out
}

func replaceSubmissionAssetHashesTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	batchID, submissionID string,
	hashes []submissionAssetHashInput,
	at time.Time,
) error {
	if err := qtx.DeleteSubmissionAssetHashesBySubmissionID(ctx, submissionID); err != nil {
		return err
	}
	for _, h := range hashes {
		if err := qtx.InsertSubmissionAssetHash(ctx, sqlcgen.InsertSubmissionAssetHashParams{
			BatchID: batchID, SubmissionID: submissionID,
			PageIndex: h.PageIndex, Sha256: h.SHA256, AssetKey: h.AssetKey, CreatedAt: at,
		}); err != nil {
			return err
		}
	}
	return nil
}
