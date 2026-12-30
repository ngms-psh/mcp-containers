FROM golang:1.27.5@sha256:3e9fdd830830e9c6005d172aefd8a14aa1fd193c9975c6cb244b7810173f6d1a AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/tunnel .
# The license text of everything that ends up in the program.
RUN mkdir /out/licenses && cp "$(go env GOROOT)/LICENSE" /out/licenses/go && \
    go list -deps -f '{{with .Module}}{{if not .Main}}{{.Path}} {{.Dir}}{{end}}{{end}}' . | sort -u | \
    while read -r path dir; do \
      for file in LICENSE PATENTS AUTHORS; do \
        [ ! -f "$dir/$file" ] || cp "$dir/$file" "/out/licenses/$(echo "$path" | tr / _).$file"; \
      done; \
    done && cp /usr/share/doc/ca-certificates/copyright /out/licenses/ca-certificates

FROM scratch
COPY --from=build /out/licenses /licenses
# To check the certificates of the site and the key vault when a file is tested.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /out/tunnel /tunnel
USER 65532:65532
ENTRYPOINT ["/tunnel"]
