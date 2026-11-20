APP := linked-notes
LDFLAGS := -s -w

.PHONY: run app build test dist clean

run:            ## start it and open the browser
	go run .

app:            ## start it in a bare app window (Chrome, Edge, Brave or Chromium)
	go run . -app

build:          ## build ./linked-notes for this computer
	go build -ldflags "$(LDFLAGS)" -o $(APP) .

test:
	go vet ./...
	go test ./...

dist:           ## standalone programs for macOS, Linux and Windows in ./dist
	rm -rf dist && mkdir -p dist
	GOOS=darwin  GOARCH=arm64 go build -ldflags "$(LDFLAGS)" -o dist/$(APP)-macos-apple-silicon .
	GOOS=darwin  GOARCH=amd64 go build -ldflags "$(LDFLAGS)" -o dist/$(APP)-macos-intel .
	GOOS=linux   GOARCH=amd64 go build -ldflags "$(LDFLAGS)" -o dist/$(APP)-linux-amd64 .
	GOOS=linux   GOARCH=arm64 go build -ldflags "$(LDFLAGS)" -o dist/$(APP)-linux-arm64 .
	GOOS=windows GOARCH=amd64 go build -ldflags "$(LDFLAGS)" -o dist/$(APP)-windows-amd64.exe .

clean:
	rm -rf dist $(APP)
