FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
COPY pb/ ./pb/
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /vxpg-guest .

FROM scratch
COPY --from=build /vxpg-guest /vxpg-guest
ENTRYPOINT ["/vxpg-guest"]
