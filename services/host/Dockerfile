FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN go mod tidy && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /vxpg-host .

FROM scratch
COPY --from=build /vxpg-host /vxpg-host
ENTRYPOINT ["/vxpg-host"]
