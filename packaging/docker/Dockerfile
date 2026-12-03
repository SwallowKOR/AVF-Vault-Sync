FROM scratch
COPY --chown=65532:65532 rootfs/ /
COPY avfsync /avfsync
USER 65532:65532
ENTRYPOINT ["/avfsync"]
