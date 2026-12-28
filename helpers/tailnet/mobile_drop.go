//go:build lazurio_mobile

package main

import (
	"time"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// droppedReason is the reason of the Stopped state that answers the phone's wish to drop its nodes.
const droppedReason = "dropped"

// dropPatience is how long dropping waits for a node to stop. A node whose packet buffers ran out
// may never finish, and the phone must get its next one anyway.
const dropPatience = 3 * time.Second

// drop forgets every node, so the app can start it again in the same conversation, with the same
// proxy, and reports each one stopped. The open tunnels of a dropped node end with it. It returns
// after the nodes stopped or after the patience ended; what is left of a stuck node ends with the
// process.
func (n *Nodes) drop(patience time.Duration) {
	n.mu.Lock()
	dropped := make([]*node, 0, len(n.nodes))
	for tailnet, candidate := range n.nodes {
		dropped = append(dropped, candidate)
		delete(n.nodes, tailnet)
	}
	n.mu.Unlock()

	stopped := make(chan struct{}, len(dropped))
	for _, candidate := range dropped {
		candidate.cancel()
		go func() {
			_ = candidate.server.Close()
			stopped <- struct{}{}
		}()
	}
	limit := time.After(patience)
waiting:
	for range dropped {
		select {
		case <-stopped:
		case <-limit:
			n.logger.Warn("a dropped node does not stop")
			break waiting
		}
	}
	for _, candidate := range dropped {
		n.emit(&tailnetv1.NodeState{
			Tailnet: candidate.tailnet,
			State:   &tailnetv1.NodeState_Stopped{Stopped: &tailnetv1.Stopped{Reason: droppedReason}},
		})
	}
}
