# syntax=docker/dockerfile:1.7

FROM golang:1.24-alpine AS builder
WORKDIR /src

ARG GOPROXY=https://goproxy.cn|https://proxy.golang.org|direct
ARG TARGETARCH
ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=${TARGETARCH:-amd64} \
    GOTOOLCHAIN=local \
    GOPROXY=${GOPROXY}

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/hongbi-core ./cmd/hongbi-core \
    && mkdir -p /rootfs/app/data /rootfs/var/lib/hongbi-work /rootfs/run/py-tools /rootfs/etc/ssl/certs /rootfs/tmp \
    && printf 'hongbi:x:1000:1000:hongbi:/app:/sbin/nologin\n' > /rootfs/etc/passwd \
    && printf 'hongbi:x:1000:\n' > /rootfs/etc/group \
    && cp /etc/ssl/certs/ca-certificates.crt /rootfs/etc/ssl/certs/ca-certificates.crt \
    && chown -R 1000:1000 /rootfs/app /rootfs/var/lib/hongbi-work /rootfs/run/py-tools /rootfs/tmp \
    && chmod 0755 /rootfs/app /rootfs/var /rootfs/var/lib /rootfs/run \
    && chmod 0750 /rootfs/app/data /rootfs/var/lib/hongbi-work /rootfs/run/py-tools \
    && chmod 1777 /rootfs/tmp

FROM scratch AS runtime
COPY --from=builder /rootfs /
COPY --from=builder /out/hongbi-core /usr/local/bin/hongbi-core

WORKDIR /app
USER 1000:1000
EXPOSE 8083

HEALTHCHECK --interval=5s --timeout=3s --start-period=30s --retries=10 \
  CMD ["/usr/local/bin/hongbi-core", "-healthcheck"]

ENTRYPOINT ["/usr/local/bin/hongbi-core"]
