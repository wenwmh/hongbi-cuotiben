# syntax=docker/dockerfile:1.7

FROM golang:1.24-alpine AS builder
WORKDIR /src

ARG GOPROXY=https://goproxy.cn|https://proxy.golang.org|direct
ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64 \
    GOTOOLCHAIN=local \
    GOPROXY=${GOPROXY}

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/hongbi-core ./cmd/hongbi-core \
    && mkdir -p /rootfs/app/data /rootfs/etc/ssl/certs /rootfs/tmp \
    && printf 'hongbi:x:10001:10001:hongbi:/app:/sbin/nologin\n' > /rootfs/etc/passwd \
    && printf 'hongbi:x:10001:\n' > /rootfs/etc/group \
    && cp /etc/ssl/certs/ca-certificates.crt /rootfs/etc/ssl/certs/ca-certificates.crt \
    && chown -R 10001:10001 /rootfs/app /rootfs/tmp \
    && chmod 0755 /rootfs/app /rootfs/app/data \
    && chmod 1777 /rootfs/tmp

FROM scratch AS runtime
COPY --from=builder /rootfs /
COPY --from=builder /out/hongbi-core /usr/local/bin/hongbi-core

WORKDIR /app
USER 10001:10001
EXPOSE 8083

HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD ["/usr/local/bin/hongbi-core", "-healthcheck"]

ENTRYPOINT ["/usr/local/bin/hongbi-core"]
